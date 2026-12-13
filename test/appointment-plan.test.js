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

test("gateway plan_xray action (#78): only the Daysheet key, only the office's x-ray codes, logged without the patient", async (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const http = require("node:http");
  const { createGateway } = require("../gateway/app");
  const { validateConfig, hashKey } = require("../gateway/config");
  const { presetApp } = require("../gateway/presets");
  const { createGatewayClient } = require("../core/gateway-client");
  const { od, o, upcoming } = await setup(t);
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), "planx-"));
  t.after(() => fs.rmSync(logs, { recursive: true, force: true }));
  const K = { daysheet: "odg_test_daysheet_key_000000001", finder: "odg_test_finder_key_0000000002", numbers: "odg_test_numbers_key_000000003" };
  const config = validateConfig({ auditLogDir: logs, xrayPlanCodes: ["D0272", "D0274"], apps: Object.entries(K).map(([p, k]) => presetApp(p, p, hashKey(k))) });
  const srv = http.createServer(createGateway({ config, od }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => (srv.closeAllConnections(), srv.close(r))));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const ds = createGatewayClient({ url, key: K.daysheet });
  const a = upcoming[2];
  const r = await ds.action("plan_xray", { PatNum: a.PatNum, AptNum: a.AptNum, code: "D0272" });
  assert.equal(r.action, "plan_xray");
  assert.equal(o.procedurelog.find((p) => p.ProcNum === r.procedure.ProcNum).AptNum, a.AptNum);
  await assert.rejects(ds.action("plan_xray", { PatNum: a.PatNum, AptNum: a.AptNum, code: "D0272" }), (e) => e.status === 409);
  await assert.rejects(ds.action("plan_xray", { PatNum: a.PatNum, AptNum: a.AptNum, code: "D0210" }), (e) => e.status === 403, "not in this office's list");
  await assert.rejects(ds.action("plan_xray", { PatNum: a.PatNum, AptNum: a.AptNum, code: "D2740" }), (e) => e.status === 403);
  await assert.rejects(ds.action("nope", {}), (e) => e.status === 404);
  for (const k of [K.finder, K.numbers]) await assert.rejects(createGatewayClient({ url, key: k }).action("plan_xray", { PatNum: a.PatNum, AptNum: a.AptNum, code: "D0274" }), (e) => e.status === 403);
  // Still no direct writes for the Daysheet key.
  await assert.rejects(ds.request("POST", "/procedurelogs", { body: { PatNum: a.PatNum, ProcStatus: "TP", procCode: "D0274" } }), (e) => e.status === 403);
  await new Promise((r) => setTimeout(r, 100));
  const log = fs.readdirSync(logs).map((f) => fs.readFileSync(path.join(logs, f), "utf8")).join("");
  assert.match(log, /"target":"action:plan_xray"/);
  assert.ok(!log.includes(String(a.PatNum)), "no PatNum in the audit log");
  assert.throws(() => validateConfig({ xrayPlanCodes: ["D2740"], apps: [] }), /xrayPlanCodes/);
});

test("gateway lab_sync_keys action (#100): the lab key turns the tracker's case keys into LabCaseNums; the secret stays in the gateway", async (t) => {
  const http = require("node:http");
  const { createGateway } = require("../gateway/app");
  const { validateConfig, hashKey } = require("../gateway/config");
  const { presetApp } = require("../gateway/presets");
  const { createGatewayClient } = require("../core/gateway-client");
  const { caseKey } = require("../gateway/lab-sync");
  const { od, o } = await setup(t);
  const secret = "s".repeat(40);
  const K = { lab: "odg_test_lab_key_00000000000001", daysheet: "odg_test_daysheet_key_000000001" };
  const config = validateConfig({ apps: Object.entries(K).map(([p, k]) => presetApp(p, p, hashKey(k))) });
  const start = async (labSyncSecret) => {
    const srv = http.createServer(createGateway({ config, od, labSyncSecret }));
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    t.after(() => new Promise((r) => (srv.closeAllConnections(), srv.close(r))));
    return `http://127.0.0.1:${srv.address().port}`;
  };
  const url = await start(secret);
  const lab = createGatewayClient({ url, key: K.lab });
  const nums = o.labcase.map((lc) => lc.LabCaseNum).slice(0, 5);
  assert.ok(nums.length >= 2, "the demo has lab cases");
  const keys = [...nums.map((n) => caseKey(secret, n)), caseKey("x".repeat(40), nums[0])];
  const r = await lab.action("lab_sync_keys", { keys });
  assert.deepEqual(r.matches.map((m) => m.labCaseNum).sort((a, b) => a - b), [...nums].sort((a, b) => a - b));
  assert.ok(r.matches.every((m) => m.key === caseKey(secret, m.labCaseNum)));
  assert.equal(r.unmatched, 1, "a key made with another secret matches nothing");
  assert.ok(!JSON.stringify(r).includes(secret));
  await assert.rejects(lab.action("lab_sync_keys", { keys: ["od-nothex"] }), (e) => e.status === 400);
  await assert.rejects(lab.action("lab_sync_keys", { keys: Array(2001).fill(keys[0]) }), (e) => e.status === 400);
  await assert.rejects(createGatewayClient({ url, key: K.daysheet }).action("lab_sync_keys", { keys }), (e) => e.status === 403);
  // Without the secret on this gateway: a clear "not configured".
  const bare = createGatewayClient({ url: await start(""), key: K.lab });
  await assert.rejects(bare.action("lab_sync_keys", { keys }), (e) => e.status === 503);
  // The board report from #100 is on the lab key.
  // #105: a Cancelled column (0/1) from the instructions, without the instructions text.
  const open = o.labcase.filter((lc) => !lc.DateTimeChecked || lc.DateTimeChecked < "1880");
  assert.ok(open.length >= 2, "the demo has open lab cases");
  open[0].Instructions = "  CANCELLED - patient moved (2026-12-07, RM)";
  open[1].Instructions = "Shade A2, note: not CANCELLED";
  const board = (await lab.runReport("lab_cases_for_sync", { since: "2000-01-01" })).rows;
  const row = (n) => board.find((r) => r.LabCaseNum === n);
  assert.equal(row(open[0].LabCaseNum).Cancelled, 1);
  assert.equal(row(open[1].LabCaseNum).Cancelled, 0);
  assert.ok(board.every((r) => r.Cancelled === 0 || r.Cancelled === 1));
  // #119: the instructions text, for the Lab module's sorting (first 2,000 characters).
  assert.equal(row(open[0].LabCaseNum).Instructions, "  CANCELLED - patient moved (2026-12-07, RM)");
  assert.equal(row(open[1].LabCaseNum).Instructions, "Shade A2, note: not CANCELLED");
  open[1].Instructions = "x".repeat(2500);
  const long = (await lab.runReport("lab_cases_for_sync", { since: "2000-01-01" })).rows.find((r) => r.LabCaseNum === open[1].LabCaseNum);
  assert.equal(long.Instructions.length, 2000);
});

test("gateway lab_ready_note action (#100): the line goes on the case's seat appointment once, read back; wrong patient, appointment or unchecked case refused", async (t) => {
  const http = require("node:http");
  const { createGateway } = require("../gateway/app");
  const { validateConfig, hashKey } = require("../gateway/config");
  const { presetApp } = require("../gateway/presets");
  const { createGatewayClient } = require("../core/gateway-client");
  const { od, o } = await setup(t);
  const K = { lab: "odg_test_lab_key_00000000000002", daysheet: "odg_test_daysheet_key_000000002" };
  const config = validateConfig({ apps: Object.entries(K).map(([p, k]) => presetApp(p, p, hashKey(k))) });
  const srv = http.createServer(createGateway({ config, od }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => (srv.closeAllConnections(), srv.close(r))));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const lab = createGatewayClient({ url, key: K.lab });

  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const appt = o.appointment.find((a) => a.AptStatus === 1 && a.AptDateTime.slice(0, 10) > today);
  assert.ok(appt, "the demo has a future scheduled appointment");
  const lc = o.labcase[0];
  Object.assign(lc, { PatNum: appt.PatNum, AptNum: appt.AptNum, DateTimeChecked: "0001-01-01 00:00:00" });
  const body = { PatNum: appt.PatNum, AptNum: appt.AptNum, LabCaseNum: lc.LabCaseNum };
  const labName = o.laboratory.find((l) => l.LaboratoryNum === lc.LaboratoryNum).Description;

  await assert.rejects(lab.action("lab_ready_note", body), (e) => e.status === 403 && /isn't marked Checked/.test(e.message));
  lc.DateTimeChecked = `${today} 09:00:00`;
  await assert.rejects(lab.action("lab_ready_note", { ...body, PatNum: appt.PatNum + 1 }), (e) => e.status === 403);
  const other = o.appointment.find((a) => a.AptStatus === 1 && a.AptNum !== appt.AptNum);
  await assert.rejects(lab.action("lab_ready_note", { ...body, AptNum: other.AptNum }), (e) => e.status === 403);
  await assert.rejects(lab.action("lab_ready_note", { ...body, AptNum: "x" }), (e) => e.status === 400);

  const first = await lab.action("lab_ready_note", body);
  assert.equal(first.note.added, true);
  assert.equal(first.note.text, `Lab case ready to deliver (${labName})`);
  assert.ok(appt.Note.includes(first.note.text));
  const again = await lab.action("lab_ready_note", body);
  assert.equal(again.note.added, false, "asking again changes nothing");
  assert.equal(appt.Note.split(first.note.text).length - 1, 1, "the line is there once");
  await assert.rejects(createGatewayClient({ url, key: K.daysheet }).action("lab_ready_note", body), (e) => e.status === 403);
});

test("gateway row cap (#101): a key's own maxRows raises its limit above the gateway-wide default; others keep the default", async (t) => {
  const http = require("node:http");
  const { createGateway } = require("../gateway/app");
  const { validateConfig, hashKey } = require("../gateway/config");
  const { presetApp } = require("../gateway/presets");
  const { createGatewayClient } = require("../core/gateway-client");
  const { od } = await setup(t);
  const K = { finder: "odg_test_finder_key_0000000000003", daysheet: "odg_test_daysheet_key_000000003" };
  const config = validateConfig({ maxRows: 5, apps: Object.entries(K).map(([p, k]) => presetApp(p, p, hashKey(k))) });
  assert.equal(config.apps.find((a) => a.name === "finder").maxRows, 5000);
  const srv = http.createServer(createGateway({ config, od }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => (srv.closeAllConnections(), srv.close(r))));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const finder = await createGatewayClient({ url, key: K.finder }).runReport("no_future_appointment", { limit: 5000 });
  assert.ok(finder.rows.length > 5, `the finder key gets more than the default 5 (${finder.rows.length})`);
  const ds = await createGatewayClient({ url, key: K.daysheet }).runReport("unscheduled_by_patient", {});
  assert.ok(ds.rows.length <= 5, "a key without its own maxRows keeps the default");
});
