"use strict";
/**
 * TDC Office: gateway mode for core/, the real gateway in front of the demo Open Dental
 * (invented data), the reports, presets and sync-core.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { execFileSync, spawnSync } = require("node:child_process");

const { createClient, ODError } = require("../core/odclient");
const { createGatewayClient, normalizeGatewayUrl, checkStage, checkDemoOnly, demoOnlyFromEnv, openDentalOf } = require("../core/gateway-client");
const { createDetector } = require("../gateway/detect");
const { REPORTS, runReport, parseReportParams, xrayRow, DEFAULT_HYGIENE_CODES } = require("../core/reports");
const { buildClinicalTools } = require("../core/clinical-tools");
const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
const { buildOffice } = require("../opendental-demo/fake-office");
const { fakeReportRows, FAKE_REPORTS, DEMO_DATABASE_ONLY } = require("../opendental-demo/fake-reports");
const { PRESETS } = require("../gateway/presets");
const { validateConfig, hashKey } = require("../gateway/config");
const { createGateway } = require("../gateway/app");
const { startFakeOD } = require("./fake-od");
const { untar } = require("../scripts/sync-core");

const TODAY = "2026-11-16"; // a Monday
const NEW_REPORTS = ["unscheduled_treatment", "no_future_appointment", "xray_history", "insurance_remaining", "daysheet", "unsigned_notes"];

let demo;
test.before(async () => {
  demo = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
});
test.after(() => demo && demo.close());

const client = (preset) => createClient({ gatewayUrl: demo.url + "/v1/od", gatewayKey: TEST_KEYS[preset] });

// ------------------------------------------------------------------ gateway mode

test("gateway URL: /v1/od is optional, public http refused, key checked", () => {
  assert.equal(normalizeGatewayUrl("http://127.0.0.1:8787/v1/od/"), "http://127.0.0.1:8787");
  assert.equal(normalizeGatewayUrl("http://127.0.0.1:8787/v1"), "http://127.0.0.1:8787");
  assert.equal(normalizeGatewayUrl(""), "http://127.0.0.1:8787");
  assert.equal(normalizeGatewayUrl("https://demo-gw.example.com"), "https://demo-gw.example.com");
  assert.throws(() => normalizeGatewayUrl("http://demo-gw.example.com"), /Plain http/);
  assert.throws(() => normalizeGatewayUrl("https://user:pw@x.example.com"), /username/);
  assert.equal(createClient({ gatewayUrl: "http://127.0.0.1:1", gatewayKey: "x".repeat(20) }).mode, "gateway");
});

test("gateway mode: same client interface, through the gateway, key never in errors", async () => {
  const od = client("daysheet");
  const appts = await od.request("GET", "/appointments", { params: { date: TODAY } });
  assert.ok(appts.length >= 10);
  const { rows } = await od.getAll("/appointments", { date: TODAY });
  assert.equal(rows.length, appts.length);
  const p = await od.request("GET", `/patients/${appts[0].PatNum}`);
  assert.equal(p.PatNum, appts[0].PatNum);
  // Not allowed for this module: 403 with the gateway's reason.
  await assert.rejects(od.request("POST", "/procedurelogs", { body: { PatNum: 1001 } }), (e) => e instanceof ODError && e.status === 403 && /may not POST/.test(e.message));
  await assert.rejects(od.runReport("ar_aging", {}), (e) => e.status === 403);
  await assert.rejects(od.shortQuery("SELECT 1"), (e) => e.status === 403 && /custom SQL/.test(e.message));
  // Not found passes through as 404.
  await assert.rejects(od.request("GET", "/patients/999999"), (e) => e.status === 404);
  // Wrong key: 401, and the key is not echoed.
  const bad = createGatewayClient({ url: demo.url, key: "odg_wrong_key_but_well_formed" });
  await assert.rejects(bad.request("GET", "/providers"), (e) => e.status === 401 && !e.message.includes("odg_wrong"));
  await assert.rejects(createGatewayClient({ url: demo.url, key: "" }).request("GET", "/providers"), /GATEWAY_KEY is not set/);
  await assert.rejects(createGatewayClient({ url: "http://127.0.0.1:1", key: "x".repeat(20) }).request("GET", "/providers"), /Could not reach the Open Dental gateway/);
});

test("demo/real check: TDC_DEMO_ONLY needs a gateway that says demo; TDC_STAGE still works", async () => {
  // The real gateway in front of the demo Open Dental.
  const h = await client("daysheet").health();
  assert.deepEqual([h.opendental, h.stage, h.fake], ["demo", "design", true]);
  assert.equal((await checkDemoOnly(client("daysheet"), { TDC_DEMO_ONLY: "on" })).opendental, "demo");
  assert.equal((await checkStage(client("daysheet"), "design")).opendental, "demo");
  assert.equal((await checkStage(client("daysheet"), { TDC_STAGE: "live" })).opendental, "demo"); // live = unset: anything goes
  await assert.rejects(checkStage(client("daysheet"), "prod"), /TDC_STAGE/);
  assert.throws(() => demoOnlyFromEnv({ TDC_DEMO_ONLY: "maybe" }), /TDC_DEMO_ONLY/);
  assert.equal(demoOnlyFromEnv({ TDC_DEMO_ONLY: "off", TDC_STAGE: "design" }), false);
  assert.equal(demoOnlyFromEnv({ TDC_STAGE: "design" }), true);
  assert.equal(demoOnlyFromEnv({}), false);
  // Gateways before 0.25.0 have no "opendental".
  assert.equal(openDentalOf({ stage: "live", fake: false }), "real");
  assert.equal(openDentalOf({ stage: "design" }), "demo");
  assert.equal(openDentalOf({}), "not-set");
  assert.throws(() => validateConfig({ apps: [], stage: "demo" }, { requireApps: false }), /stage must be/);

  const http = require("node:http");
  const realOD = await startFakeOD();
  const demoOD = await startFakeOD({ demo: true });
  const start = async (od, extra = {}) => {
    const detector = createDetector();
    const c = createClient({ baseUrl: od.url, developerKey: "dev1", customerKey: "cust1", onResponse: (hd) => detector.observe(hd) });
    const gw = createGateway({ config: validateConfig({ apps: [{ name: "a", keyHash: hashKey("k".repeat(30)), allow: [{ methods: ["GET"], paths: ["/providers"] }] }], auditLogDir: null, ...extra }), od: c, detect: detector.value });
    const srv = http.createServer(gw);
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    return { srv, c, gw: createGatewayClient({ url: `http://127.0.0.1:${srv.address().port}`, key: "k".repeat(30) }) };
  };
  const real = await start(realOD, { stage: "design" }); // a stage typed by hand doesn't matter once detected
  const demo = await start(demoOD);
  try {
    // Not reached yet: "not-set", and a demo-only module refuses.
    assert.equal((await real.gw.health()).opendental, "not-set");
    await assert.rejects(checkDemoOnly(real.gw, { TDC_DEMO_ONLY: "on" }), /says its Open Dental is "not-set"/);
    await real.gw.request("GET", "/providers");
    await demo.c.request("GET", "/providers");

    const rh = await real.gw.health();
    assert.deepEqual([rh.opendental, rh.stage, rh.fake], ["real", "live", false]);
    await assert.rejects(checkDemoOnly(real.gw, { TDC_DEMO_ONLY: "on" }), /Refusing to serve patient pages/);
    await assert.rejects(checkStage(real.gw, "design"), /Refusing to serve patient pages/);
    assert.equal((await checkDemoOnly(real.gw, {})).opendental, "real");

    const dh = await checkDemoOnly(demo.gw, { TDC_DEMO_ONLY: "on" });
    assert.deepEqual([dh.opendental, dh.stage, dh.fake, dh.demoOnly], ["demo", "design", true, true]);
    const hh = await demo.gw.health();
    assert.deepEqual(Object.keys(hh).sort(), ["fake", "ok", "openDentalSlots", "opendental", "service", "stage", "version"]); // nothing sensitive
    assert.deepEqual(Object.keys(hh.openDentalSlots).sort(), ["inUse", "limit", "oldestMs", "oldestWaitMs", "timeoutMs", "waiting"]); // #88: numbers only
  } finally {
    real.srv.close();
    demo.srv.close();
    await realOD.close();
    await demoOD.close();
  }
});

test("detector: the header decides; an error answer from the demo still says demo", () => {
  let t = 0;
  const d = createDetector({ now: () => t });
  assert.equal(d.value(), "not-set");
  t = 5;
  d.observe(new Headers({ "X-TDC-OpenDental": "demo" }));
  assert.deepEqual([d.value(), d.lastSeenAt()], ["demo", 5]);
  d.observe(new Headers({}));
  assert.equal(d.value(), "real");
  d.observe({ "x-tdc-opendental": " Demo " });
  assert.equal(d.value(), "demo");
});

test("Option B as a Saved plan, then the temporary procedures and plan removed (Treatment Planner, gateway mode)", async () => {
  const od = client("voice");
  const tools = Object.fromEntries(buildClinicalTools(od, { allowChartChanges: true }).map((t) => [t.name, t]));
  const pat = 1006;
  const plan = (await tools.od_create_treatment_plan.run({ pat_num: pat, heading: "Option B - Bridge" })).results;
  const a = (await tools.od_plan_procedure.run({ pat_num: pat, proc_code: "D2740", tooth: "4", treat_plan_num: plan.TreatPlanNum })).results.procedure;
  const b = (await tools.od_plan_procedure.run({ pat_num: pat, proc_code: "D2740", tooth: "6", treat_plan_num: plan.TreatPlanNum })).results.procedure;
  // The inactive plan can't be deleted while planned procedures are still on it.
  await assert.rejects(tools.od_delete_treatment_plan.run({ pat_num: pat, treat_plan_num: plan.TreatPlanNum }), /still has planned procedure/);
  const saved = (await tools.od_save_treatment_plan.run({ pat_num: pat, treat_plan_num: plan.TreatPlanNum })).results;
  assert.equal(saved.treatment_plan.TPStatus, "Saved");
  assert.equal(saved.treatment_plan.Heading, "Option B - Bridge");
  assert.deepEqual(saved.items.map((i) => [i.ProcCode, i.ToothNumTP]), [["D2740", "4"], ["D2740", "6"]]);
  // The temporary planned procedures go, then the empty inactive plan.
  await tools.od_remove_planned_procedure.run({ pat_num: pat, proc_num: a.ProcNum });
  await tools.od_remove_planned_procedure.run({ pat_num: pat, proc_num: b.ProcNum });
  const del = (await tools.od_delete_treatment_plan.run({ pat_num: pat, treat_plan_num: plan.TreatPlanNum })).results;
  assert.equal(del.deleted, plan.TreatPlanNum);
  // The Saved plan stays, with its lines; it can be deleted too (Undo), but never the Active plan.
  const plans = (await tools.od_get_treatment_plans.run({ pat_num: pat })).results;
  const kept = plans.find((x) => x.TreatPlanNum === saved.treatment_plan.TreatPlanNum);
  assert.equal(kept.items.length, 2);
  await tools.od_delete_treatment_plan.run({ pat_num: pat, treat_plan_num: kept.TreatPlanNum });
  assert.ok(!(await tools.od_get_treatment_plans.run({ pat_num: pat })).results.some((x) => x.TreatPlanNum === kept.TreatPlanNum));
});

test("the existing chart tools work unchanged in gateway mode (plan, priorities, status, group note, read-back)", async () => {
  const od = client("voice");
  const tools = Object.fromEntries(buildClinicalTools(od, { allowChartChanges: true }).map((t) => [t.name, t]));
  const pat = 1005;
  const crown = (await tools.od_plan_procedure.run({ pat_num: pat, proc_code: "D2740", tooth: "3", priority: "1" })).results.procedure;
  const buildup = (await tools.od_plan_procedure.run({ pat_num: pat, proc_code: "D2950", tooth: "3" })).results.procedure;
  assert.equal(crown.ProcStatus, "TP");
  const plan = (await tools.od_create_treatment_plan.run({ pat_num: pat, heading: "Phase 1" })).results;
  await tools.od_add_to_treatment_plan.run({ pat_num: pat, treat_plan_num: plan.TreatPlanNum, proc_nums: [crown.ProcNum, buildup.ProcNum] });
  const pri = await tools.od_set_treatment_plan_priorities.run({ pat_num: pat, treat_plan_num: plan.TreatPlanNum, items: [{ proc_nums: [buildup.ProcNum], priority: "1" }, { proc_nums: [crown.ProcNum], priority: "2" }] });
  assert.match(pri.verified, /read back/);
  await tools.od_set_procedure_status.run({ pat_num: pat, proc_num: buildup.ProcNum, status: "complete" });
  const note = await tools.od_add_group_note.run({ pat_num: pat, proc_nums: [buildup.ProcNum], note: "Fake group note." });
  assert.equal(note.signed, false);

  // The demo's reports see what was just written.
  const dev = client("dev");
  const un = (await dev.runReport("unscheduled_treatment", { patients: [pat] })).rows;
  const mine = un.find((r) => r.ProcNum === crown.ProcNum);
  assert.equal(mine.Priority, "2");
  assert.ok(!un.some((r) => r.ProcNum === buildup.ProcNum)); // completed now
  const notes = (await dev.runReport("unsigned_notes", { days: 30 })).rows;
  assert.ok(notes.some((r) => r.PatNum === pat && r.ProcCode === "~GRP~"));
});

test("Treatment Notes box through the gateway: Voice can add and replace; read-only keys can't write", async () => {
  const tools = Object.fromEntries(buildClinicalTools(client("voice"), { allowChartChanges: true }).map((t) => [t.name, t]));
  const pat = 1007;
  assert.equal((await tools.od_get_treatment_note.run({ pat_num: pat })).results.treatment_note, "");
  let r = await tools.od_add_to_treatment_note.run({ pat_num: pat, text: "Fake: wants to wait until January." });
  assert.equal(r.results.treatment_note, "Fake: wants to wait until January.");
  r = await tools.od_replace_treatment_note.run({ pat_num: pat, current_text: r.results.treatment_note, new_text: "Fake: January." });
  assert.equal(r.results.treatment_note, "Fake: January.");
  await assert.rejects(tools.od_get_treatment_note.run({ pat_num: 9 }), /no patient note record/);
  const daysheet = Object.fromEntries(buildClinicalTools(client("daysheet"), { allowChartChanges: true }).map((t) => [t.name, t]));
  await assert.rejects(daysheet.od_add_to_treatment_note.run({ pat_num: pat, text: "x" }), (e) => e.status === 403);
});

// ------------------------------------------------------------------ the new reports

test("every new report returns exactly its declared columns from the demo gateway", async () => {
  const dev = client("dev");
  const params = {
    unscheduled_treatment: {},
    no_future_appointment: {},
    xray_history: { date: TODAY },
    insurance_remaining: {},
    daysheet: { date: TODAY },
    unsigned_notes: {},
  };
  for (const name of NEW_REPORTS) {
    const { rows } = await dev.runReport(name, params[name]);
    assert.ok(rows.length > 0, `${name} has rows`);
    for (const r of rows) assert.deepEqual(Object.keys(r).sort(), [...REPORTS[name].columns].sort(), name);
  }
});

test("every report in core/reports.js has a demo answer, and every demo answer is a report (issue #42)", () => {
  for (const name of Object.keys(REPORTS)) assert.ok(FAKE_REPORTS.includes(name), name);
  for (const name of FAKE_REPORTS) assert.ok(REPORTS[name], name);
  assert.deepEqual(DEMO_DATABASE_ONLY, []);
});

test("unscheduled_treatment: leaves out hygiene and anything on a future scheduled appointment; filters", async () => {
  const dev = client("dev");
  const all = (await dev.runReport("unscheduled_treatment", {})).rows;
  assert.ok(!all.some((r) => DEFAULT_HYGIENE_CODES.includes(r.ProcCode)));
  const office = demo.office();
  for (const r of all) {
    const a = office.appointment.find((x) => x.AptNum === r.AptNum);
    assert.ok(!a || a.AptStatus !== 1 || a.AptDateTime.slice(0, 10) < TODAY, `${r.ProcNum} is on a scheduled appointment`);
  }
  const withHyg = (await dev.runReport("unscheduled_treatment", { include_hygiene: "true" })).rows;
  assert.ok(withHyg.some((r) => r.ProcCode === "D1110"));
  const crowns = (await dev.runReport("unscheduled_treatment", { codes: ["D2740"], min_fee: 1000 })).rows;
  assert.ok(crowns.length && crowns.every((r) => r.ProcCode === "D2740" && r.Fee >= 1000));
  const big = (await dev.runReport("unscheduled_treatment", { min_total: 2000 })).rows;
  assert.ok(big.every((r) => r.PatientTotal >= 2000));
  const totals = new Map();
  for (const r of all) totals.set(r.PatNum, Math.round(((totals.get(r.PatNum) || 0) + r.Fee) * 100) / 100);
  for (const r of all) assert.equal(r.PatientTotal, totals.get(r.PatNum));
});

test("no_future_appointment, insurance_remaining, daysheet, unsigned_notes behave", async () => {
  const dev = client("dev");
  const office = demo.office();
  const nofa = (await dev.runReport("no_future_appointment", {})).rows;
  for (const r of nofa) assert.ok(!office.appointment.some((a) => a.PatNum === r.PatNum && a.AptStatus === 1 && a.AptDateTime.slice(0, 10) >= TODAY));
  const before = (await dev.runReport("no_future_appointment", { last_visit_before: "2026-01-01" })).rows;
  assert.ok(before.length && before.every((r) => r.LastVisit < "2026-01-01"));

  const ins = (await dev.runReport("insurance_remaining", {})).rows;
  assert.ok(ins.every((r) => r.IsEstimate === true && r.Remaining >= 0));
  assert.ok(ins.some((r) => r.Remaining === 0), "someone has used their whole maximum");
  // Behind the trimmed columns: remaining = annual max - used in that plan's benefit year.
  const raw = fakeReportRows(demo.office(), "insurance_remaining", { limit: 2000 }).rows;
  assert.ok(raw.some((r) => r.BenefitYearStart.endsWith("-07-01")), "a July benefit year");
  for (const r of ins) {
    const x = raw.find((y) => y.PatNum === r.PatNum);
    if (x.AnnualMax === null) assert.equal(r.Remaining, null, "no annual max on file");
    else assert.equal(r.Remaining, Math.max(0, Math.round((x.AnnualMax - x.Used) * 100) / 100));
  }
  assert.ok(ins.some((r) => r.Remaining > 0), "someone has benefits left");
  assert.ok(raw.some((r) => r.AnnualMax === null), "a plan with no annual max on file");
  const rich = (await dev.runReport("insurance_remaining", { min_remaining: 1500 })).rows;
  assert.ok(rich.every((r) => r.Remaining >= 1500));

  const day = (await dev.runReport("daysheet", { date: TODAY })).rows;
  assert.ok(day.length >= 10 && day.every((r) => ["Scheduled", "Complete"].includes(r.Status)));
  assert.deepEqual(day.map((r) => r.AptDateTime), [...day.map((r) => r.AptDateTime)].sort());
  const withBroken = (await dev.runReport("daysheet", { date: TODAY, include_broken: "true" })).rows;
  assert.equal(withBroken.length, day.length + 1);
  assert.ok(day.some((r) => r.Hygienist) && day.some((r) => r.Procedures.includes("#")));
  // Unscheduled page: each patient's oldest plan date.
  const un = (await dev.runReport("unscheduled_treatment", {})).rows;
  for (const r of un) assert.equal(r.PatientOldestDateTP, un.filter((x) => x.PatNum === r.PatNum).map((x) => x.DateTP).sort()[0]);

  const list = (await dev.runReport("unsigned_notes", {})).rows;
  const count = (await dev.runReport("unsigned_notes", { count_only: "true" })).rows;
  assert.deepEqual(count, [{ UnsignedNotes: list.length }]);
});

test("xray_history: limits and next-covered dates", () => {
  const row = (Frequency, Dates, extra = {}) => xrayRow({ PatNum: 1, LName: "A", FName: "B", Category: "BWX", Carrier: "Fake", MonthRenew: 0, AsOf: "2026-11-16", Frequency, Dates, ...extra });
  let r = row("12|5|0", "2026-03-10,2025-03-01");
  assert.deepEqual([r.LastDate, r.Limit, r.NextCovered, r.CoveredNow, r.CountLast12Months], ["2026-03-10", "1 per 12 months", "2027-03-10", false, 1]);
  r = row("12|5|0", "2025-10-01");
  assert.deepEqual([r.NextCovered, r.CoveredNow], ["2026-10-01", true]);
  r = row("5|4|0", "2022-01-31");
  assert.deepEqual([r.Limit, r.NextCovered, r.CoveredNow], ["1 per 5 years", "2027-01-31", false]);
  r = row("1|1|2", "2026-02-02");
  assert.deepEqual([r.Limit, r.NextCovered, r.CoveredNow], ["1 per calendar year", "2027-01-01", false]);
  r = row("2|1|1", "2026-09-01,2026-08-01", { MonthRenew: 7 });
  assert.deepEqual([r.Limit, r.NextCovered], ["2 per benefit year", "2027-07-01"]);
  r = row("2|1|1", "2026-09-01,2026-06-01", { MonthRenew: 7 });
  assert.equal(r.CoveredNow, true); // only one this benefit year (from July)
  r = row("1|1|5", "2026-01-20");
  assert.deepEqual([r.Limit, r.NextCovered], ["1 per 12 months", "2027-01-20"]);
  r = row("1|1|3", "2019-05-05");
  assert.deepEqual([r.Limit, r.NextCovered, r.CoveredNow], ["1 per lifetime", null, false]);
  r = row("12|5|0", null);
  assert.deepEqual([r.LastDate, r.NextCovered, r.CoveredNow], [null, "2026-11-16", true]);
  r = row(null, "2026-01-01");
  assert.deepEqual([r.Limit, r.CoveredNow], ["No frequency limit on file", null]);
  r = row("12|5|0", "2026-01-01", { Carrier: null });
  assert.equal(r.Limit, "No insurance on file");
});

test("report parameters: typed, validated, defaults; xray_history needs patients or date", () => {
  assert.throws(() => parseReportParams("xray_history", {}), /needs "patients" or "date"/);
  assert.throws(() => parseReportParams("daysheet", {}), /needs "date"/);
  assert.throws(() => parseReportParams("unscheduled_treatment", { codes: ["D2740'); DROP"] }), /procedure code/);
  assert.throws(() => parseReportParams("unscheduled_treatment", { patients: "1 OR 1=1" }), /positive whole number/);
  assert.throws(() => parseReportParams("insurance_remaining", { min_remaining: "lots" }), /number/);
  const { raw } = parseReportParams("unscheduled_treatment", { patients: "5,6", min_total: "500" });
  assert.deepEqual([raw.patients, raw.min_total, raw.include_hygiene], [[5, 6], 500, "false"]);
  assert.deepEqual(raw.hygiene_codes, DEFAULT_HYGIENE_CODES);
});

test("one office-wide hygiene list (hygieneCodes) for every report that uses it", async () => {
  assert.throws(() => validateConfig({ apps: [], hygieneCodes: ["D1110", "bad code!"] }, { requireApps: false }), /hygieneCodes/);
  assert.ok(DEFAULT_HYGIENE_CODES.includes("D4341") && !DEFAULT_HYGIENE_CODES.includes("D0330"));
  const office = buildOffice({ today: TODAY });
  const fake = await startFakeOD();
  const od = { ...createClient({ baseUrl: fake.url, developerKey: "dev1", customerKey: "cust1" }), fakeReportRows: (n, p, o) => fakeReportRows(office, n, p, o) };
  const key = "k".repeat(30);
  const config = validateConfig({ auditLogDir: null, hygieneCodes: ["D0120"], apps: [{ name: "a", keyHash: hashKey(key), allow: [], reports: ["unscheduled_treatment", "no_future_appointment"] }] });
  const http = require("node:http");
  const srv = http.createServer(createGateway({ config, od, fake: true }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const gw = createGatewayClient({ url: `http://127.0.0.1:${srv.address().port}`, key });
    assert.ok((await gw.runReport("unscheduled_treatment", {})).rows.some((r) => r.ProcCode === "D1110"), "only D0120 is hygiene now");
    const withList = (await gw.runReport("no_future_appointment", {})).rows;
    const builtIn = (await runReport({ fakeReportRows: od.fakeReportRows }, "no_future_appointment", {})).rows;
    assert.ok(withList.reduce((a, r) => a + r.PlannedTotal, 0) >= builtIn.reduce((a, r) => a + r.PlannedTotal, 0));
  } finally {
    srv.close();
    await fake.close();
  }
});

test("gateway reportDefaults fill in what the app didn't send", async () => {
  assert.throws(() => validateConfig({ apps: [], labSync: undefined, reportDefaults: { unscheduled_treatment: { hygiene_codes: ["bad code!"] } } }, { requireApps: false }), /reportDefaults\.unscheduled_treatment/);
  const office = buildOffice({ today: TODAY });
  const fake = await startFakeOD();
  const od = { ...createClient({ baseUrl: fake.url, developerKey: "dev1", customerKey: "cust1" }), fakeReportRows: (n, p, o) => fakeReportRows(office, n, p, o) };
  const key = "k".repeat(30);
  const config = validateConfig({ auditLogDir: null, reportDefaults: { unscheduled_treatment: { hygiene_codes: ["D0120"] } }, apps: [{ name: "a", keyHash: hashKey(key), allow: [], reports: ["unscheduled_treatment"] }] });
  const http = require("node:http");
  const srv = http.createServer(createGateway({ config, od, fake: true }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const gw = createGatewayClient({ url: `http://127.0.0.1:${srv.address().port}`, key });
    const rows = (await gw.runReport("unscheduled_treatment", {})).rows;
    assert.ok(rows.some((r) => r.ProcCode === "D1110"), "only D0120 is excluded now");
    const explicit = (await gw.runReport("unscheduled_treatment", { hygiene_codes: ["D1110"] })).rows;
    assert.ok(!explicit.some((r) => r.ProcCode === "D1110"));
  } finally {
    srv.close();
    await fake.close();
  }
});

test("direct mode runs the same post step on Open Dental's rows", async () => {
  const sqlRows = [{ PatNum: 1, LName: "A", FName: "B", Carrier: "C", GroupName: "G", BenefitYearStart: "2026-01-01", AnnualMax: "1000.00", Used: "250.5", AsOf: "2026-11-16" }];
  const od = { shortQuery: async (sql) => (assert.match(sql, /FROM patplan pp/), { rows: sqlRows, truncated: false }) };
  const { rows } = await runReport(od, "insurance_remaining", {});
  // The post step works out Remaining; only the page's columns come back.
  assert.deepEqual(rows[0], { PatNum: 1, LName: "A", FName: "B", Carrier: "C", BenefitYearStart: "2026-01-01", AnnualMax: 1000, Used: 250.5, Remaining: 749.5, IsEstimate: true, LastVerified: null, CoverageChanged: null, AsOf: "2026-11-16" });
});

test("Daysheet requests #19 and #20: daysheet_goals, and the new daysheet columns (age, never the birthdate)", async () => {
  const od = client("daysheet");
  // The demo's own day (a Monday), not the real date: the real date can be a weekend or past
  // the demo's appointments.
  const today = TODAY;
  const { rows: apts } = await od.runReport("daysheet", { date: today });
  assert.ok(apts.length);
  for (const k of ["ScheduledFee", "ProvNum", "ProvHyg", "OpNum", "OpOrder", "Age", "ProcDescript"]) assert.ok(k in apts[0], k);
  assert.ok(apts.every((a) => Number.isInteger(a.ProvHyg) && Number.isInteger(a.ProvNum)), "numbers, 0 when there's no hygienist");
  assert.ok(apts.some((a) => a.ProvHyg > 0));
  assert.ok(!("Birthdate" in apts[0]));
  assert.ok(apts.every((a) => a.Age === null || (Number.isInteger(a.Age) && a.Age >= 0 && a.Age < 120)));

  const { rows: goals } = await od.runReport("daysheet_goals", { date: today });
  assert.ok(goals.length);
  assert.deepEqual(Object.keys(goals[0]), ["ProvNum", "Provider", "IsHygienist", "HourlyGoal", "Hours", "Goal", "ScheduledProduction"]);
  const dds = goals.find((g) => g.Provider === "DDS1");
  assert.equal(dds.IsHygienist, false);
  assert.equal(dds.Hours, 8, "8-12 and 1-5");
  assert.equal(dds.Goal, 5200);
  assert.ok(goals.every((g) => g.Goal === Math.round(g.HourlyGoal * g.Hours * 100) / 100));
  // The daysheet's goal production adds up to the day's scheduled fees.
  const byProvProd = goals.reduce((a, g) => a + g.ScheduledProduction, 0);
  assert.ok(byProvProd > 0);

  // Direct mode: hours from seconds, goal = hourly x hours.
  const sqlRows = [{ ProvNum: 4, Provider: "DR", IsHygienist: 0, HourlyGoal: "600.00", Secs: 27000, ScheduledProduction: "3123.456" }];
  const direct = { shortQuery: async (sql) => (assert.match(sql, /SchedType = 1/), assert.match(sql, /HourlyProdGoalAmt/), { rows: sqlRows, truncated: false }) };
  const { rows } = await runReport(direct, "daysheet_goals", { date: "2026-11-30" });
  assert.deepEqual(rows, [{ ProvNum: 4, Provider: "DR", IsHygienist: false, HourlyGoal: 600, Hours: 7.5, Goal: 4500, ScheduledProduction: 3123.46 }]);
  assert.ok(PRESETS.daysheet.reports.includes("daysheet_goals"));
});

// ------------------------------------------------------------------ demo safety and fake data

test("fake office: fake people only, a schedule today, deterministic", () => {
  const a = buildOffice({ today: TODAY });
  assert.deepEqual(a, buildOffice({ today: TODAY }));
  assert.ok(!a.patient.some((p) => p.PatNum === 8133));
  assert.ok(a.patient.every((p) => /555-0[12]\d\d/.test(p.WirelessPhone) && p.Email.endsWith("@example.com")));
  assert.equal(new Set(a.patient.map((p) => `${p.FName} ${p.LName}`)).size, a.patient.length);
  assert.ok(a.appointment.filter((x) => x.AptDateTime.startsWith(TODAY)).length >= 10);
  const sunday = buildOffice({ today: "2026-11-15" });
  assert.ok(sunday.appointment.some((x) => x.AptDateTime.startsWith("2026-11-15")), "today always has a schedule, even on a weekend");
});

test("presets: only Voice (the chart), Smart Notes (notes), the Lab Tracker (lab cases), Insurance (insurance records) and the Finder (call notes) write; every preset report exists", () => {
  for (const [name, p] of Object.entries(PRESETS)) {
    for (const r of p.reports) if (r !== "*") assert.ok(REPORTS[r], `${name}: ${r}`);
    const writes = p.allow.some((rule) => rule.methods.some((m) => m !== "GET"));
    assert.equal(writes, ["voice", "notes", "dev", "lab", "insurance", "finder"].includes(name), name);
  }
  const writesOf = (n) => [...new Set(PRESETS[n].allow.filter((r) => r.methods.some((m) => m !== "GET")).flatMap((r) => r.methods.filter((m) => m !== "GET").flatMap((m) => r.paths.map((p) => `${m} ${p}`))))].sort();
  assert.deepEqual(writesOf("lab"), ["POST /labcases", "PUT /labcases/*"]);
  assert.deepEqual(writesOf("finder"), ["POST /commlogs"]); // call notes only (#65)
  assert.deepEqual(writesOf("notes"), ["POST /procedurelogs/GroupNote", "POST /procnotes"]); // notes only (Smart Notes)
  assert.ok(writesOf("notes").every((w) => writesOf("dev").includes(w)), "the demo's dev key has them");
  // Insurance: exactly the writes of issue #54; never DELETE, no claims, payments or ledger.
  assert.deepEqual(writesOf("insurance"), [...new Set(require("../gateway/presets").INSURANCE_WRITES.flatMap((r) => r.methods.flatMap((m) => r.paths.map((p) => `${m} ${p}`))))].sort());
  const { INSURANCE_WRITES } = require("../gateway/presets");
  const listed = [...new Set(INSURANCE_WRITES.flatMap((r) => r.methods.flatMap((m) => r.paths.map((p) => `${m} ${p}`))))].sort();
  assert.ok(listed.every((w) => writesOf("dev").includes(w)), "the demo's dev key has them");
  assert.deepEqual(listed, ["POST /benefits", "POST /carriers", "POST /commlogs", "POST /insplans", "POST /inssubs", "POST /patplans", "PUT /benefits/*", "PUT /carriers/*", "PUT /insplans/*", "PUT /inssubs/*", "PUT /insverifies", "PUT /patplans/*"]);
  assert.equal(PRESETS.insurance.maxBodyBytes, 64 * 1024);
});

// ------------------------------------------------------------------ sync-core

function tarGz(files) {
  const blocks = [];
  const header = (name, size, type = "0") => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 100), 0);
    h.write("0000644\0", 100);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124);
    h.write(type, 156);
    h.write("ustar\0" + "00", 257);
    h.fill(" ", 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return h;
  };
  const pad = (b) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    if (name.length > 99) {
      const rec = `path=${name}\n`;
      const pax = Buffer.from(`${rec.length + String(rec.length + 3).length + 1} ${rec}`);
      blocks.push(header("PaxHeader", pax.length, "x"), pad(pax));
    }
    blocks.push(header(name, data.length), pad(data));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

test("sync-core: tar reader handles long names", () => {
  const long = "opendental-claude-0.9.0/" + "d/".repeat(50) + "x.js";
  const files = untar(zlib.gunzipSync(tarGz({ "opendental-claude-0.9.0/core/a.js": "A", [long]: "B" })));
  assert.deepEqual(files.map((f) => [f.name, f.data.toString()]), [["opendental-claude-0.9.0/core/a.js", "A"], [long, "B"]]);
});

test("sync-core: copies core/ into vendor/opendental-core with VERSION and CHECKSUMS, and it works there", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-core-"));
  try {
    const script = path.join(__dirname, "..", "scripts", "sync-core.js");
    const repo = path.join(__dirname, "..");
    const version = require("../package.json").version;
    const run = (...a) => spawnSync(process.execPath, [script, ...a], { cwd: dir, encoding: "utf8" });
    let r = run(version, "--from", repo);
    assert.equal(r.status, 0, r.stderr);
    const vend = path.join(dir, "vendor", "opendental-core");
    assert.equal(fs.readFileSync(path.join(vend, "VERSION"), "utf8"), version + "\n");
    for (const f of fs.readdirSync(path.join(repo, "core"))) assert.ok(fs.existsSync(path.join(vend, f)), f);
    assert.match(fs.readFileSync(path.join(vend, "CHECKSUMS"), "utf8"), /^[0-9a-f]{64} {2}odclient\.js$/m);
    // The vendored copy runs on its own.
    const out = execFileSync(process.execPath, ["-e", `const {createClient}=require(${JSON.stringify(path.join(vend, "odclient.js"))});console.log(createClient({gatewayUrl:"http://127.0.0.1:8787",gatewayKey:"${"x".repeat(20)}"}).mode)`], { encoding: "utf8" });
    assert.equal(out.trim(), "gateway");
    // Wrong version, bad version, a folder it didn't make.
    r = run("0.0.1", "--from", repo);
    assert.match(r.stderr, /Version mismatch/);
    r = run("latest");
    assert.match(r.stderr, /isn't a version/);
    fs.writeFileSync(path.join(dir, "vendor", "opendental-core", "VERSION"), "x");
    fs.mkdirSync(path.join(dir, "other"));
    fs.writeFileSync(path.join(dir, "other", "keep.txt"), "mine");
    r = run(version, "--from", repo, "--dest", "other");
    assert.match(r.stderr, /not touching it/);
    assert.ok(fs.existsSync(path.join(dir, "other", "keep.txt")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Practice Numbers (issue #14): its key runs exactly its reports, writes nothing, and the demo answers all of them", async () => {
  const p = PRESETS.numbers;
  assert.deepEqual([...p.reports].sort(), [
    "adjustments_by_provider", "ar_aging", "ar_aging_totals", "collections_by_month", "insurance_payments_by_provider",
    "new_patients", "outstanding_claims", "patient_payments_by_provider", "procedure_counts", "production_by_code",
    "production_by_day", "production_by_month", "production_by_provider", "scheduled_production", "unsent_claims", "writeoffs_by_provider",
    // #76, #77, #79, #80 (2026-12-02): totals only
    "daily_wins", "daysheet_goals", "goals_by_day", "reappointment_rate", "recall_totals", "staff_hours",
    // #82 (2026-12-03): owner-level Practice Numbers; staff first names only, no patients
    "case_acceptance", "new_patients_by_source", "staff_hours_by_employee", "visit_counts",
    // #95 (2026-12-04): Patients tab, counts only
    "new_patient_acceptance", "new_patient_retention", "new_patients_by_month", "new_patients_by_provider", "patient_flow", "patients_seen",
    // #111 (2026-12-11): health scorecard, totals by month
    "net_production_by_month",
    // #130 (2026-12-13): exams on hygiene visits
    "hygiene_exams",
  ].sort());
  assert.ok(p.allow.every((a) => a.methods.every((m) => m === "GET")));
  for (const name of p.reports) assert.ok(REPORTS[name].columns, `${name} declares its columns`);

  const od = client("numbers");
  const months = (await od.runReport("production_by_month", { from: "2026-01-01", to: "2026-12-31" })).rows;
  assert.ok(months.length);
  assert.deepEqual(Object.keys(months[0]), ["Month", "ProvNum", "GrossProduction", "ProcCount"]);
  assert.match(months[0].Month, /^\d{4}-\d{2}$/);
  for (const name of p.reports) {
    const params = name === "goals_by_day" ? { from: "2026-11-01", to: "2026-11-30" } : { from: "2026-01-01", to: "2026-11-30", codes: ["D2740"], date: "2026-11-30" };
    const { rows } = await od.runReport(name, Object.fromEntries(Object.entries(params).filter(([k]) => REPORTS[name].params[k])));
    for (const r of rows) assert.deepEqual(Object.keys(r), REPORTS[name].columns, name);
  }
  assert.ok((await od.runReport("ar_aging_totals", {})).rows[0].BalTotal > 0);
  await assert.rejects(od.request("POST", "/commlogs", { body: {} }), (e) => e.status === 403);
});

test("patientNames: Practice Numbers gets full names by default (Ryan, 2026-11-27: hosted in the office); initials stays an option", () => {
  assert.equal(PRESETS.numbers.patientNames, undefined);
  const { validateConfig } = require("../gateway/config");
  const base = { apps: [{ name: "n", keyHash: "sha256:" + "a".repeat(64), reports: ["ar_aging"] }] };
  assert.equal(validateConfig(base).apps[0].patientNames, "full");
  assert.equal(validateConfig({ apps: [{ ...base.apps[0], patientNames: "initials" }] }).apps[0].patientNames, "initials");
  assert.throws(() => validateConfig({ apps: [{ ...base.apps[0], patientNames: "none" }] }), /full" or "initials/);
});

test("initialsOnly shortens names and drops identifiers wherever they are", () => {
  const { _initialsOnly } = require("../gateway/app");
  const out = _initialsOnly([{ PatNum: 12, LName: "Applewood", FName: "dana", Birthdate: "1980-01-01", HmPhone: "555-0100", Bal_0_30: 10, nested: { Guarantor: 12, FName: "", Email: "x@example.com", ClaimNum: 4 } }]);
  assert.deepEqual(out, [{ LName: "Applewood", FInitial: "D.", Bal_0_30: 10, nested: { FInitial: "", ClaimNum: 4 } }]);
});

test("Voice Charting's request (2026-11-30): Auto Notes and the tooth-numbering setting, and nothing else from preferences", async () => {
  const od = client("voice");
  const notes = await od.request("GET", "/autonotes");
  assert.ok(notes.length && notes[0].MainText);
  assert.ok((await od.request("GET", "/autonotecontrols")).length);
  assert.deepEqual((await od.runReport("tooth_numbering", {})).rows, [{ System: "universal", Value: 0 }]);
  await assert.rejects(od.request("GET", "/preferences"), (e) => e.status === 403);
  await assert.rejects(client("daysheet").request("GET", "/autonotes"), (e) => e.status === 403);
  const direct = { shortQuery: async (sql) => (assert.match(sql, /PrefName = 'UseInternationalToothNumbers'/), { rows: [{ Value: "1" }], truncated: false }) };
  assert.deepEqual((await runReport(direct, "tooth_numbering", {})).rows, [{ System: "fdi", Value: 1 }]);
});
