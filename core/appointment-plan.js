"use strict";
/**
 * Planned work on an upcoming appointment (issue #78).
 *
 * Open Dental attaches treatment-planned procedures to scheduled appointments, so they show
 * on the visit. Used by:
 *  - od_plan_procedure's apt_num (Claude), and
 *  - the gateway's plan_xray action (the Dental Daysheet's one write, TDC-Office-Plan #285),
 *    which may only plan the office's x-ray codes.
 * Both go through the same checks: the appointment is the patient's, scheduled, and today or
 * later; the same code isn't already planned for the patient; and the saved procedure is read
 * back before anyone is told it worked.
 */

const { ODError, listAll } = require("./odclient");

// BWX (2 and 4 films) and FMX; the gateway's office config can change the list.
const DEFAULT_XRAY_PLAN_CODES = ["D0272", "D0274", "D0210"];

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const posInt = (name, v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new ODError(`${name} must be a positive whole number.`, { code: "bad_input" });
  return n;
};

/** The appointment, if it is this patient's, scheduled, and today or later; else an error. */
async function upcomingAppointment(od, aptNum, patNum, today = localToday()) {
  const appt = await od.request("GET", `/appointments/${posInt("apt_num", aptNum)}`);
  if (!appt || Number(appt.PatNum) !== Number(patNum)) {
    throw new ODError(`Appointment ${aptNum} belongs to a different patient. Nothing was changed.`, { code: "forbidden" });
  }
  const status = String(appt.AptStatus);
  if (status !== "Scheduled" && status !== "1") {
    throw new ODError(`Appointment ${aptNum} is not a scheduled appointment (it is ${status}). Nothing was changed.`, { code: "forbidden" });
  }
  const date = String(appt.AptDateTime || "").slice(0, 10);
  if (!date || date < today) throw new ODError(`Appointment ${aptNum} is in the past (${date}). Nothing was changed.`, { code: "forbidden" });
  return appt;
}

const codeOf = (p) => String(p.procCode || p.ProcCode || "").toUpperCase();
const isPlanned = (p) => String(p.ProcStatus) === "TP" || String(p.ProcStatus) === "1";

/**
 * Plan one x-ray code for a patient on their upcoming appointment.
 * Returns { ProcNum, AptNum, procCode, ProcDate, ProvNum, AptDateTime }.
 */
async function planXray(od, { patNum, aptNum, code, codes = DEFAULT_XRAY_PLAN_CODES, today = localToday() }) {
  const pat = posInt("PatNum", patNum);
  const want = String(code || "").trim().toUpperCase();
  const allowed = (codes || []).map((c) => String(c).toUpperCase());
  if (!allowed.includes(want)) {
    throw new ODError(`Only these x-ray codes can be planned here: ${allowed.join(", ")}. Nothing was changed.`, { code: "forbidden" });
  }
  const appt = await upcomingAppointment(od, aptNum, pat, today);
  const apt = Number(appt.AptNum || aptNum);
  // Already planned (on this visit or not scheduled yet)? Don't add a second one.
  const planned = (await listAll(od, "/procedurelogs", { PatNum: pat })).filter((p) => isPlanned(p) && codeOf(p) === want);
  const same = planned.find((p) => Number(p.AptNum) === apt || !Number(p.AptNum));
  if (same) {
    throw new ODError(
      `${want} is already planned for this patient (procedure ${same.ProcNum}${Number(same.AptNum) ? `, on appointment ${same.AptNum}` : ", not scheduled"}). Nothing was changed.`,
      { code: "exists" },
    );
  }
  const prov = Number(appt.ProvHyg) > 0 ? Number(appt.ProvHyg) : Number(appt.ProvNum) || undefined;
  const body = { PatNum: pat, ProcDate: String(appt.AptDateTime).slice(0, 10), ProcStatus: "TP", procCode: want, AptNum: apt };
  if (prov) body.ProvNum = prov;
  const created = await od.request("POST", "/procedurelogs", { body });
  const procNum = Number(created && created.ProcNum);
  if (!procNum) throw new ODError("Open Dental did not return the new procedure's number; check the chart before retrying.", { code: "not_applied" });
  const back = await od.request("GET", `/procedurelogs/${procNum}`);
  const bad = [];
  if (Number(back.PatNum) !== pat) bad.push("patient");
  if (!isPlanned(back)) bad.push(`status (${back.ProcStatus})`);
  if (codeOf(back) !== want) bad.push(`code (${codeOf(back)})`);
  if (Number(back.AptNum) !== apt) bad.push(`appointment (${back.AptNum})`);
  if (bad.length) {
    throw new ODError(`Open Dental saved procedure ${procNum} but not as asked: ${bad.join(", ")} differ. Check the chart; treat this as NOT done.`, { code: "not_applied" });
  }
  return { ProcNum: procNum, AptNum: apt, procCode: want, ProcDate: body.ProcDate, ProvNum: Number(back.ProvNum) || null, AptDateTime: appt.AptDateTime };
}

module.exports = { planXray, upcomingAppointment, DEFAULT_XRAY_PLAN_CODES };
