"use strict";
// Issue #78: planned work on an upcoming appointment (od_plan_procedure apt_num, and the
// Daysheet's plan_xray action), against the demo Open Dental.

const test = require("node:test");
const assert = require("node:assert/strict");
const { startDemoOpenDental } = require("../opendental-demo/server");
const { createClient } = require("../core/odclient");
const { planXray, upcomingAppointment } = require("../core/appointment-plan");
const { buildClinicalTools } = require("../core/clinical-tools");

const d = new Date();
const TODAY = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

async function setup(t) {
  const demo = await startDemoOpenDental({ port: 0, today: TODAY });
  t.after(() => demo.close());
  const od = createClient({ baseUrl: demo.url, developerKey: "anyDevKey", customerKey: "anyCustKey" });
  const o = demo.demo.office();
  const upcoming = o.appointment.filter((a) => a.AptStatus === 1 && a.AptDateTime.slice(0, 10) > TODAY);
  const done = o.appointment.find((a) => a.AptStatus === 2);
  return { od, o, upcoming, done };
}

test("planXray: plans an x-ray on the patient's upcoming appointment, read back; refuses everything else", async (t) => {
  const { od, o, upcoming, done } = await setup(t);
  const a = upcoming[0];
  const b = upcoming.find((x) => x.PatNum !== a.PatNum);
  const r = await planXray(od, { patNum: a.PatNum, aptNum: a.AptNum, code: "d0274", today: TODAY });
  assert.equal(r.AptNum, a.AptNum);
  assert.equal(r.procCode, "D0274");
  const saved = o.procedurelog.find((p) => p.ProcNum === r.ProcNum);
  assert.equal(saved.ProcStatus, 1, "treatment planned");
  assert.equal(saved.AptNum, a.AptNum, "on the visit");
  assert.equal(saved.ProcDate, a.AptDateTime.slice(0, 10));
  const before = o.procedurelog.length;
  const no = async (args, code) => assert.rejects(planXray(od, { today: TODAY, ...args }), (e) => e.code === code && /Nothing was changed/.test(e.message), JSON.stringify(args));
  await no({ patNum: a.PatNum, aptNum: a.AptNum, code: "D0274" }, "exists"); // twice
  await no({ patNum: a.PatNum, aptNum: a.AptNum, code: "D2740" }, "forbidden"); // not an x-ray
  await no({ patNum: a.PatNum, aptNum: a.AptNum, code: "D0330" }, "forbidden"); // an x-ray, but not in the office list
  await no({ patNum: a.PatNum, aptNum: b.AptNum, code: "D0210" }, "forbidden"); // someone else's appointment
  await no({ patNum: done.PatNum, aptNum: done.AptNum, code: "D0210" }, "forbidden"); // not scheduled / in the past
  await assert.rejects(planXray(od, { patNum: a.PatNum, aptNum: 0, code: "D0210", today: TODAY }), (e) => e.code === "bad_input");
  assert.equal(o.procedurelog.length, before, "nothing else was written");
  // A different office list (gateway config) is honoured.
  await assert.rejects(planXray(od, { patNum: a.PatNum, aptNum: a.AptNum, code: "D0210", codes: ["D0272"], today: TODAY }), (e) => e.code === "forbidden");
  assert.ok(await upcomingAppointment(od, a.AptNum, a.PatNum, TODAY));
});

test("od_plan_procedure apt_num: planned work goes on the patient's upcoming appointment, never someone else's", async (t) => {
  const { od, o, upcoming } = await setup(t);
  const tools = buildClinicalTools(od, { allowChartChanges: true });
  const plan = tools.find((x) => x.name === "od_plan_procedure");
  const a = upcoming[1];
  const b = upcoming.find((x) => x.PatNum !== a.PatNum);
  const r = await plan.run({ pat_num: a.PatNum, proc_code: "D1110", apt_num: a.AptNum });
  const num = Number(JSON.stringify(r).match(/"ProcNum":\s*(\d+)/)[1]);
  const saved = o.procedurelog.find((p) => p.ProcNum === num);
  assert.equal(saved.AptNum, a.AptNum);
  assert.equal(saved.ProcStatus, 1);
  await assert.rejects(plan.run({ pat_num: a.PatNum, proc_code: "D1110", apt_num: b.AptNum }), (e) => e.code === "forbidden");
  // Without the chart setting, nothing.
  const off = buildClinicalTools(od, { allowChartChanges: false }).find((x) => x.name === "od_plan_procedure");
  await assert.rejects(off.run({ pat_num: a.PatNum, proc_code: "D1110", apt_num: a.AptNum }));
});
