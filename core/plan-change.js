"use strict";
/**
 * opendental-claude#142 (Ryan, 2026-12-14: "Need the option to add, subtract surfaces on plan or
 * remove buildup", in Smart Notes while writing the note). One gateway action for the notes key,
 * narrower than Treatment Planner's pass-through:
 *  - only a treatment-planned (TP/TPi) procedure of the named patient; completed work never;
 *  - change only its surfaces and/or its code (e.g. MO D2392 → MOD D2393), or remove it;
 *  - every change is read back.
 * Uses the connector's own od_update_planned_procedure / od_remove_planned_procedure checks.
 * Smart Notes shows the before and after and calls this only on the provider's tap.
 */

const { ODError } = require("./odclient");
const { buildClinicalTools } = require("./clinical-tools");

const STATUS = { 1: "TP", 2: "C", 3: "EC", 4: "EO", 5: "R", 6: "D", 7: "Cn", 8: "TPi" };
const statusOf = (p) => (STATUS[p.ProcStatus] || String(p.ProcStatus || ""));
const brief = (p) => ({
  ProcNum: Number(p.ProcNum),
  procCode: String(p.procCode ?? p.ProcCode ?? ""),
  ToothNum: String(p.ToothNum ?? ""),
  Surf: String(p.Surf ?? ""),
  ProcStatus: statusOf(p),
});
const posInt = (name, v) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new ODError(`${name} must be a positive whole number. Nothing was changed.`, { code: "bad_input" });
  return n;
};

async function planChange(od, b = {}) {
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
  if (!p || Number(p.PatNum) !== patNum) throw new ODError(`Procedure ${procNum} belongs to a different patient. Nothing was changed.`, { code: "forbidden" });
  const before = brief(p);
  if (!["TP", "TPi"].includes(before.ProcStatus)) {
    throw new ODError(`Procedure ${procNum} is ${before.ProcStatus || "not planned"}: only planned procedures change here. Change completed work in Open Dental. Nothing was changed.`, { code: "forbidden" });
  }

  const tools = Object.fromEntries(buildClinicalTools(od, { allowChartChanges: true }).map((t) => [t.name, t]));
  if (remove) {
    await tools.od_remove_planned_procedure.run({ pat_num: patNum, proc_num: procNum });
    let after = null;
    try {
      after = await od.request("GET", `/procedurelogs/${procNum}`);
    } catch (e) {
      if (!(e instanceof ODError) || (e.code !== "not_found" && e.status !== 404)) throw e;
    }
    if (after && statusOf(after) !== "D") throw new ODError(`Open Dental answered, but procedure ${procNum} is still there. Check it in Open Dental.`, { code: "not_applied" });
    return { removed: before };
  }
  const args = { pat_num: patNum, proc_num: procNum, sync_plan_items: false };
  if (surfaces !== undefined) args.surfaces = surfaces;
  if (procCode !== undefined) args.proc_code = procCode;
  await tools.od_update_planned_procedure.run(args);
  return { before, after: brief(await od.request("GET", `/procedurelogs/${procNum}`)) };
}

module.exports = { planChange };
