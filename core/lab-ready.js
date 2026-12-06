"use strict";
/**
 * "Lab case ready to deliver" on the seat appointment (opendental-claude #100).
 *
 * The lab tracker sync used to write this line when a case was checked. The Lab module of the
 * Dental Office Suite now asks the gateway for it (action lab_ready_note) after staff mark the
 * case Checked. The checks:
 *  - the lab case is this patient's, is checked, and its seat appointment is the one named;
 *  - the appointment is this patient's, scheduled, and today or later;
 *  - the line is added once (asking again changes nothing), and read back before anyone is
 *    told it worked.
 */

const { ODError } = require("./odclient");
const { upcomingAppointment } = require("./appointment-plan");

const READY_TEXT = "Lab case ready to deliver";

const posInt = (name, v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new ODError(`${name} must be a positive whole number.`, { code: "bad_input" });
  return n;
};
const blank = (v) => !v || String(v).startsWith("0001") || String(v) < "1880";

async function labReadyNote(od, { patNum, aptNum, labCaseNum, today }) {
  const pat = posInt("PatNum", patNum);
  const apt = posInt("AptNum", aptNum);
  const lcNum = posInt("LabCaseNum", labCaseNum);

  const lc = await od.request("GET", `/labcases/${lcNum}`);
  if (!lc || Number(lc.PatNum) !== pat) {
    throw new ODError(`Lab case ${lcNum} belongs to a different patient. Nothing was changed.`, { code: "forbidden" });
  }
  if (Number(lc.AptNum) !== apt) {
    throw new ODError(`Appointment ${apt} is not lab case ${lcNum}'s seat appointment. Nothing was changed.`, { code: "forbidden" });
  }
  if (blank(lc.DateTimeChecked)) {
    throw new ODError(`Lab case ${lcNum} isn't marked Checked yet. Nothing was changed.`, { code: "forbidden" });
  }
  const appt = await upcomingAppointment(od, apt, pat, today);

  let lab = "";
  if (Number(lc.LaboratoryNum) > 0) {
    try {
      const l = await od.request("GET", `/laboratories/${Number(lc.LaboratoryNum)}`);
      lab = String((l && l.Description) || "").trim().slice(0, 60);
    } catch (e) {
      if (!(e instanceof ODError) || ["unreachable", "redirect"].includes(e.code)) throw e;
    }
  }
  const text = lab ? `${READY_TEXT} (${lab})` : READY_TEXT;
  const result = (added, a) => ({ PatNum: pat, AptNum: apt, LabCaseNum: lcNum, AptDateTime: a.AptDateTime, text, added });

  if (String(appt.Note || "").includes(text)) return result(false, appt);
  await od.request("PUT", `/appointments/${apt}/Note`, { body: { Note: text } });
  const after = await od.request("GET", `/appointments/${apt}`);
  if (!String((after && after.Note) || "").includes(text)) {
    throw new ODError(`Open Dental accepted the note for appointment ${apt} but it isn't on the appointment. Treat this change as NOT made.`, { code: "not_applied" });
  }
  return result(true, after);
}

module.exports = { labReadyNote, READY_TEXT };
