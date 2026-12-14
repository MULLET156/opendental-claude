"use strict";
/**
 * opendental-claude#142. Smart Notes, while writing the visit's note, changes one procedure of the
 * named patient: its surfaces and/or code (e.g. MO D2392 → MOD D2393), or removes it (a buildup
 * that wasn't needed). Narrower than Treatment Planner's pass-through.
 *
 *  - Ryan, 2026-12-14 9:39 AM: planned (TP/TPi) procedures.
 *  - Ryan, 2026-12-14 11:56 AM: "make fee follow the code also allow changes even if marked
 *    complete". So the fee is set from the fee schedule Open Dental would use for the new code,
 *    and a COMPLETED procedure may change too, only when it was completed today, is on no
 *    claim, and has no payment or adjustment on it.
 *
 * Open Dental's API won't change the code or surfaces of a completed procedure, so for one done
 * today this sets it back to planned, changes it, and sets it complete again on the same date.
 * If a step fails it puts the status back. Every change is read back.
 */

const { ODError, listAll } = require("./odclient");
const { buildClinicalTools } = require("./clinical-tools");

const STATUS = { 1: "TP", 2: "C", 3: "EC", 4: "EO", 5: "R", 6: "D", 7: "Cn", 8: "TPi" };
const statusOf = (p) => STATUS[p.ProcStatus] || String(p.ProcStatus || "");
const day = (d) => String(d || "").slice(0, 10);
const today = () => new Date().toLocaleDateString("en-CA"); // the office's date (TZ set by the installer)
const brief = (p) => ({
  ProcNum: Number(p.ProcNum),
  procCode: String(p.procCode ?? p.ProcCode ?? ""),
  ToothNum: String(p.ToothNum ?? ""),
  Surf: String(p.Surf ?? ""),
  ProcStatus: statusOf(p),
  ProcDate: day(p.ProcDate),
  ProcFee: Number(p.ProcFee ?? 0),
});
const posInt = (name, v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new ODError(`${name} must be a positive whole number. Nothing was changed.`, { code: "bad_input" });
  return n;
};
const refuse = (msg) => new ODError(`${msg} Nothing was changed.`, { code: "forbidden" });
const quiet404 = async (fn) => {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ODError && (e.status === 404 || e.code === "not_found")) return null;
    throw e;
  }
};

/**
 * The fee schedule Open Dental uses for a procedure: the patient's own, else the primary insurance
 * plan's, else the procedure's provider's (else the patient's primary provider's).
 */
async function feeSchedFor(od, patNum, provNum) {
  const pat = (await od.request("GET", `/patients/${patNum}`)) || {};
  if (Number(pat.FeeSched) > 0) return { feeSched: Number(pat.FeeSched), from: "patient" };
  const primary = (await listAll(od, "/patplans", { PatNum: patNum })).filter((x) => Number(x.PatNum) === patNum).sort((a, b) => Number(a.Ordinal) - Number(b.Ordinal))[0];
  if (primary && Number(primary.InsSubNum) > 0) {
    const sub = await quiet404(() => od.request("GET", `/inssubs/${primary.InsSubNum}`));
    const plan = sub && Number(sub.PlanNum) > 0 ? await quiet404(() => od.request("GET", `/insplans/${sub.PlanNum}`)) : null;
    if (plan && Number(plan.FeeSched) > 0) return { feeSched: Number(plan.FeeSched), from: "insurance plan" };
  }
  for (const prov of [provNum, Number(pat.PriProv)]) {
    if (!(prov > 0)) continue;
    const pr = await quiet404(() => od.request("GET", `/providers/${prov}`));
    if (pr && Number(pr.FeeSched) > 0) return { feeSched: Number(pr.FeeSched), from: "provider" };
  }
  return null;
}

/** The fee for a code in a schedule: this provider/clinic's own row first, else the general one; the newest when doubled. */
async function feeIn(od, feeSched, codeNum, provNum, clinicNum) {
  const rows = (await listAll(od, "/fees", { FeeSched: feeSched, CodeNum: codeNum })).filter((f) => Number(f.FeeSched) === feeSched && Number(f.CodeNum) === codeNum);
  const rank = (f) => (Number(f.ProvNum) === provNum && provNum > 0 ? 2 : Number(f.ProvNum) === 0 ? 0 : -9) + (Number(f.ClinicNum) === clinicNum && clinicNum > 0 ? 1 : Number(f.ClinicNum) === 0 ? 0 : -9);
  const best = rows.filter((f) => rank(f) >= 0).sort((a, b) => rank(b) - rank(a) || Number(b.FeeNum) - Number(a.FeeNum))[0];
  return best ? Number(best.Amount) : null;
}

/** Completed today, on no claim, no payment or adjustment: else refuse with the reason. */
async function checkCompletedToday(od, patNum, p, now) {
  const num = Number(p.ProcNum);
  if (day(p.ProcDate) !== now) throw refuse(`Procedure ${num} was completed on ${day(p.ProcDate)}, not today: change it in Open Dental.`);
  const cps = (await listAll(od, "/claimprocs", { ProcNum: num })).filter((c) => Number(c.ProcNum) === num);
  if (cps.some((c) => Number(c.ClaimNum) > 0)) throw refuse(`Procedure ${num} is on an insurance claim: change it in Open Dental.`);
  if (cps.some((c) => Number(c.InsPayAmt) > 0)) throw refuse(`Procedure ${num} has an insurance payment: change it in Open Dental.`);
  const splits = (await listAll(od, "/paysplits", { PatNum: patNum })).filter((s) => Number(s.ProcNum) === num);
  if (splits.length) throw refuse(`Procedure ${num} has a payment on it: change it in Open Dental.`);
  const adjs = (await listAll(od, "/adjustments", { PatNum: patNum })).filter((a) => Number(a.ProcNum) === num);
  if (adjs.length) throw refuse(`Procedure ${num} has an adjustment on it: change it in Open Dental.`);
}

async function planChange(od, b = {}, { today: officeToday } = {}) {
  const patNum = posInt("PatNum", b.PatNum);
  const procNum = posInt("ProcNum", b.ProcNum);
  const remove = b.remove === true;
  const surfaces = b.surfaces === undefined || b.surfaces === null ? undefined : String(b.surfaces).trim().toUpperCase();
  const procCode = b.procCode === undefined || b.procCode === null ? undefined : String(b.procCode).trim();
  const other = Object.keys(b).filter((k) => !["PatNum", "ProcNum", "remove", "surfaces", "procCode"].includes(k));
  if (other.length) throw new ODError(`Only surfaces, procCode or remove can be changed here (not ${other.join(", ")}). Nothing was changed.`, { code: "bad_input" });
  if (remove && (surfaces !== undefined || procCode !== undefined)) throw new ODError("Either remove the procedure or change it, not both. Nothing was changed.", { code: "bad_input" });
  if (!remove && !surfaces && !procCode) throw new ODError("Send surfaces and/or procCode, or remove: true. Nothing was changed.", { code: "bad_input" });

  const p = await od.request("GET", `/procedurelogs/${procNum}`);
  if (!p || Number(p.PatNum) !== patNum) throw refuse(`Procedure ${procNum} belongs to a different patient.`);
  const before = brief(p);
  const planned = ["TP", "TPi"].includes(before.ProcStatus);
  if (!planned && before.ProcStatus !== "C") {
    throw refuse(`Procedure ${procNum} is ${before.ProcStatus || "not planned"}: only planned procedures, or ones completed today, change here. Change it in Open Dental.`);
  }
  if (!planned) await checkCompletedToday(od, patNum, p, officeToday || today());

  if (remove) {
    // Open Dental deletes TP/TPi and (23.1.11+) completed procedures not tied to claims, payments or adjustments.
    await od.request("DELETE", `/procedurelogs/${procNum}`);
    const after = await quiet404(() => od.request("GET", `/procedurelogs/${procNum}`));
    if (after && statusOf(after) !== "D") throw new ODError(`Open Dental answered, but procedure ${procNum} is still there. Check it in Open Dental.`, { code: "not_applied" });
    return { removed: before };
  }

  const tools = Object.fromEntries(buildClinicalTools(od, { allowChartChanges: true }).map((t) => [t.name, t]));
  const args = { pat_num: patNum, proc_num: procNum, sync_plan_items: false };
  if (surfaces !== undefined) args.surfaces = surfaces;
  if (procCode !== undefined) args.proc_code = procCode;
  const codeChanges = procCode !== undefined && procCode.toUpperCase() !== before.procCode.toUpperCase();

  let reopened = false;
  const restore = async () => {
    if (!reopened) return "";
    try {
      await od.request("PUT", `/procedurelogs/${procNum}`, { body: { ProcStatus: "C", ProcDate: before.ProcDate } });
      return " Its status was put back to complete.";
    } catch {
      return ` IT IS NOW TREATMENT-PLANNED: set procedure ${procNum} complete again in Open Dental.`;
    }
  };
  let fee = null;
  try {
    if (!planned) {
      // The API won't change a completed procedure's code or surfaces: planned, change, complete again.
      await od.request("PUT", `/procedurelogs/${procNum}`, { body: { ProcStatus: "TP" } });
      reopened = true;
    }
    await tools.od_update_planned_procedure.run(args);
    if (codeChanges) {
      const now = await od.request("GET", `/procedurelogs/${procNum}`);
      const sched = await feeSchedFor(od, patNum, Number(now.ProvNum));
      const amount = sched ? await feeIn(od, sched.feeSched, Number(now.CodeNum), Number(now.ProvNum), Number(now.ClinicNum || 0)) : null;
      fee = { ...(sched || { feeSched: null, from: null }), amount };
      if (amount !== null && amount !== Number(now.ProcFee)) await od.request("PUT", `/procedurelogs/${procNum}`, { body: { ProcFee: amount } });
    }
    if (reopened) {
      await od.request("PUT", `/procedurelogs/${procNum}`, { body: { ProcStatus: "C", ProcDate: before.ProcDate } });
      reopened = false;
    }
  } catch (e) {
    const note = await restore();
    if (e instanceof ODError) {
      e.message = `${e.message}${note}`;
      throw e;
    }
    throw new ODError(`${e.message || e}${note}`, { code: "not_applied" });
  }

  const after = brief(await od.request("GET", `/procedurelogs/${procNum}`));
  const wrong = [];
  if (after.ProcStatus !== before.ProcStatus) wrong.push(`status ${after.ProcStatus}`);
  if (after.ProcDate !== before.ProcDate) wrong.push(`date ${after.ProcDate}`);
  if (after.ToothNum !== before.ToothNum) wrong.push(`tooth ${after.ToothNum}`);
  if (procCode !== undefined && after.procCode.toUpperCase() !== procCode.toUpperCase()) wrong.push(`code ${after.procCode}`);
  if (fee && fee.amount !== null && after.ProcFee !== fee.amount) wrong.push(`fee ${after.ProcFee}`);
  if (wrong.length) throw new ODError(`Open Dental answered, but procedure ${procNum} reads back with ${wrong.join(", ")}. Check it in Open Dental.`, { code: "not_applied" });
  const out = { before, after };
  if (fee) out.fee = fee.amount === null ? { ...fee, note: `No fee for ${after.procCode} in this fee schedule; the fee was left at ${after.ProcFee}.` } : fee;
  return out;
}

module.exports = { planChange, feeSchedFor, feeIn };
