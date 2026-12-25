"use strict";
// The shared demo Open Dental (issue #42): the real gateway, connected to it, as in the office.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { startDemoOpenDental, shiftDates } = require("../opendental-demo/server");
const { createClient } = require("../core/odclient");
const { createGateway } = require("../gateway/app");
const { validateConfig, hashKey } = require("../gateway/config");
const { presetApp } = require("../gateway/presets");
const { createDetector } = require("../gateway/detect");
const { createGatewayClient, checkDemoOnly } = require("../core/gateway-client");
const { REPORTS } = require("../core/reports");

const TODAY = "2026-11-30";
const KEY = "k".repeat(40);

function tmp(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "oddemo-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/** Demo Open Dental + the real gateway with a "dev" app (every report, reads and the chart writes). */
async function stack(t, { dataDir = null, today = TODAY } = {}) {
  const demo = await startDemoOpenDental({ port: 0, dataDir, today });
  const detector = createDetector();
  const od = createClient({ baseUrl: demo.url, developerKey: "anyDevKey", customerKey: "anyCustKey", maxRows: 5000, onResponse: (h) => detector.observe(h) });
  const config = validateConfig({ auditLogDir: null, maxRows: 5000, apps: [presetApp("dev", "dev", hashKey(KEY))] });
  const srv = http.createServer(createGateway({ config, od, detect: detector.value }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const gw = createGatewayClient({ url: `http://127.0.0.1:${srv.address().port}`, key: KEY });
  const close = async () => {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    await demo.close();
  };
  t.after(close);
  return { demo, od, gw, close };
}

const SAMPLE = { claim: 1, from: "2026-01-01", to: "2026-11-30", codes: ["D2740", "D2391"], since: "2026-01-01", date: TODAY, patplans: [80001, 80002], plans: [1, 2], patients: [1003, 1004, 1005] };

test("demo Open Dental: identifies itself, any keys work, no keys don't; plain SQL is refused", async (t) => {
  const { demo, od, gw } = await stack(t);
  const r = await fetch(`${demo.url}/tdc-demo`, { headers: { Authorization: "ODFHIR a/b" } });
  assert.equal(r.headers.get("x-tdc-opendental"), "demo");
  assert.deepEqual([(await r.json()).demo, r.status], [true, 200]);
  const no = await fetch(`${demo.url}/providers`);
  assert.equal(no.status, 401);
  assert.equal(no.headers.get("x-tdc-opendental"), "demo");
  await od.request("GET", "/providers");
  const h = await checkDemoOnly(gw, { TDC_DEMO_ONLY: "on" });
  assert.deepEqual([h.opendental, h.stage, h.fake], ["demo", "design", true]);
  await assert.rejects(od.shortQuery("SELECT COUNT(*) FROM patient"), /no database to run SQL on/);
  // For Voice Charting: procedure default notes and Auto Notes.
  const codes = await od.request("GET", "/procedurecodes");
  for (const c of ["D2740", "D2391", "D1110", "D0120", "D2950"]) assert.match(codes.find((x) => x.ProcCode === c).DefaultNote, /___/, c);
  assert.ok((await od.request("GET", "/autonotes")).length >= 4);
});

test("demo Open Dental: every report in core/reports.js answers through the real gateway, in its columns", async (t) => {
  const { gw, od } = await stack(t);
  await od.request("GET", "/providers");
  for (const [name, def] of Object.entries(REPORTS)) {
    const input = {};
    for (const [k, s] of Object.entries(def.params)) if (s.required) input[k] = k === "patient" ? 1003 : SAMPLE[k];
    if (def.check) def.params.date ? (input.date = TODAY) : def.params.plans ? (input.plans = [1, 2, 3]) : Object.assign(input, { from: "2026-11-01", to: "2026-11-30" });
    const { rows } = await gw.runReport(name, input);
    assert.ok(Array.isArray(rows), name);
    if (def.columns) for (const row of rows) assert.deepEqual(Object.keys(row), (def.columnsFor && def.columnsFor(input)) || def.columns, name);
  }
  // A few that must not be empty, so pages have something to show.
  for (const name of ["daysheet", "production_by_month", "collections_by_month", "ar_aging", "outstanding_claims", "recall_overdue", "lab_cases_open", "unscheduled_treatment", "new_patients"]) {
    const def = REPORTS[name];
    const input = {};
    for (const [k, s] of Object.entries(def.params)) if (s.required) input[k] = SAMPLE[k];
    assert.ok((await gw.runReport(name, input)).rows.length > 0, `${name} has rows`);
  }
  const np = (await gw.runReport("new_patients", { from: "2025-12-01", to: "2026-11-30" })).rows[0];
  assert.ok(np.NewPatients >= 10, "about two years of new patients");
  const months = (await gw.runReport("collections_by_month", { from: "2024-12-01", to: "2026-11-30" })).rows;
  assert.ok(months.length >= 23, "about 24 months of collections");
});

test("demo Open Dental: writes are kept across a restart, and Reset puts it back", async (t) => {
  const dataDir = tmp(t);
  let s = await stack(t, { dataDir });
  const before = await s.od.request("GET", "/patientnotes/1003");
  await s.od.request("PUT", "/patientnotes/1003", { body: { Treatment: "Demo plan: crown #30 (invented)" } });
  await s.close();

  s = await stack(t, { dataDir });
  assert.equal((await s.od.request("GET", "/patientnotes/1003")).Treatment, "Demo plan: crown #30 (invented)");
  assert.ok(fs.existsSync(path.join(dataDir, "demo-state.json")));

  await s.od.request("POST", "/tdc-demo/reset", { body: {} });
  assert.equal((await s.od.request("GET", "/patientnotes/1003")).Treatment, before.Treatment);
});

test("demo Open Dental: moves with the calendar by whole weeks, keeping what was written", async (t) => {
  const dataDir = tmp(t);
  let s = await stack(t, { dataDir, today: TODAY });
  await s.od.request("PUT", "/patientnotes/1003", { body: { Treatment: "kept" } });
  const firstAppt = s.demo.demo.office().appointment[0].AptDateTime;
  await s.close();

  s = await stack(t, { dataDir, today: "2026-12-17" }); // 17 days later: shifted 14
  const o = s.demo.demo.office();
  assert.equal(o.today, "2026-12-17");
  assert.equal(o.appointment[0].AptDateTime.slice(0, 10), require("../opendental-demo/fake-office").addDays(firstAppt.slice(0, 10), 14));
  assert.equal((await s.od.request("GET", "/patientnotes/1003")).Treatment, "kept");
  assert.ok((await s.gw.runReport("daysheet", { date: "2026-12-17" })).rows.length >= 1, "today still has a schedule");
  await s.close();

  // Nothing written: simply today's practice, with a full day.
  const fresh = tmp(t);
  s = await stack(t, { dataDir: fresh, today: TODAY });
  await s.od.request("GET", "/providers");
  await s.close();
  s = await stack(t, { dataDir: fresh, today: "2026-12-17" });
  assert.ok((await s.gw.runReport("daysheet", { date: "2026-12-17" })).rows.length >= 10);

  const x = shiftDates({ Birthdate: "1980-01-01", AptDateTime: "2026-01-01 08:00:00", DateTimeRecd: "0001-01-01 00:00:00" }, 7);
  assert.deepEqual(x, { Birthdate: "1980-01-01", AptDateTime: "2026-01-08 08:00:00", DateTimeRecd: "0001-01-01 00:00:00" });
});

test("finder_patients (#51): age, provider, last and next visit for any active patient; filters; no birthdate or contact details", async (t) => {
  const { gw } = await stack(t);
  const all = (await gw.runReport("finder_patients", {})).rows;
  assert.ok(all.length >= 40);
  for (const r of all) assert.deepEqual(Object.keys(r), ["PatNum", "LName", "FName", "Age", "PriProv", "Provider", "LastVisit", "NextVisit", "NextVisitBooked", "AsOf"]);
  // #122: when the next visit was made; only with a next visit, never after today.
  assert.ok(all.every((r) => (r.NextVisitBooked === null || r.NextVisit) && (!r.NextVisitBooked || r.NextVisitBooked <= r.AsOf)));
  assert.ok(all.some((r) => r.NextVisit && r.LastVisit), "patients with both a last and a next visit");
  assert.ok(all.some((r) => !r.NextVisit), "and some with no next visit");
  const kids = (await gw.runReport("finder_patients", { max_age: 17 })).rows;
  assert.ok(kids.length && kids.every((r) => r.Age <= 17));
  const lapsed = (await gw.runReport("finder_patients", { last_visit_before: "2026-01-01" })).rows;
  assert.ok(lapsed.every((r) => r.LastVisit && r.LastVisit < "2026-01-01"));
  const two = (await gw.runReport("finder_patients", { patients: [all[0].PatNum, all[1].PatNum] })).rows;
  assert.deepEqual(two.map((r) => r.PatNum).sort(), [all[0].PatNum, all[1].PatNum].sort());
  // The Treatment Finder's own key may run it.
  const { TEST_KEYS } = require("../opendental-demo/stack");
  assert.ok(require("../gateway/presets").PRESETS.finder.reports.includes("finder_patients"));
  assert.ok(TEST_KEYS.finder);
});

test("Treatment Finder lists (#122): planned_from, hygiene_lapsed, booked_by_patient", async (t) => {
  const { gw } = await stack(t);
  const all = (await gw.runReport("unscheduled_by_patient", {})).rows;
  const recent = (await gw.runReport("unscheduled_by_patient", { planned_from: "2026-06-01" })).rows;
  assert.ok(recent.length > 0 && recent.length < all.length, `planned in the last months are a part (${recent.length} of ${all.length})`);
  assert.ok(recent.every((r) => r.OldestDateTP >= "2026-06-01"));
  const tot = (await gw.runReport("unscheduled_totals", { planned_from: "2026-06-01" })).rows[0];
  assert.equal(tot.Patients, recent.length);
  const lapsed = (await gw.runReport("hygiene_lapsed", { min_visits: 2, years: 3, lapsed_months: 9 })).rows;
  for (const r of lapsed) {
    assert.deepEqual(Object.keys(r), ["PatNum", "LName", "FName", "HygieneVisits", "LastHygiene", "AsOf"]);
    assert.ok(r.HygieneVisits >= 2 && r.LastHygiene < r.AsOf);
  }
  const fp = (await gw.runReport("finder_patients", { patients: lapsed.map((r) => r.PatNum).slice(0, 50).concat([1]) })).rows;
  assert.ok(fp.filter((r) => lapsed.some((l) => l.PatNum === r.PatNum)).every((r) => !r.NextVisit), "no one lapsed has a visit booked");
  assert.ok((await gw.runReport("hygiene_lapsed", { min_visits: 50 })).rows.length <= lapsed.length);
  const pats = all.map((r) => r.PatNum).concat((await gw.runReport("finder_patients", {})).rows.filter((r) => r.NextVisit).map((r) => r.PatNum)).slice(0, 200);
  const booked = (await gw.runReport("booked_by_patient", { patients: pats })).rows;
  for (const r of booked) {
    assert.deepEqual(Object.keys(r), ["PatNum", "Procedures", "Total", "AsOf"]);
    assert.ok(pats.includes(r.PatNum) && r.Procedures > 0 && r.Total >= 0);
  }
  await assert.rejects(gw.runReport("booked_by_patient", {}));
  // #132: recall_overdue for a short list of patients, complete.
  const ro = (await gw.runReport("recall_overdue", { limit: 5000 })).rows;
  assert.ok(ro.length >= 3);
  const some = [...new Set(ro.map((r) => r.PatNum))].slice(0, 3);
  const ros = (await gw.runReport("recall_overdue", { patients: some, limit: 5000 })).rows;
  assert.deepEqual([...new Set(ros.map((r) => r.PatNum))].sort(), [...some].sort());
  assert.equal(ros.length, ro.filter((r) => some.includes(r.PatNum)).length);
  const P = require("../gateway/presets").PRESETS.finder.reports;
  assert.ok(P.includes("hygiene_lapsed") && P.includes("booked_by_patient"));
});

test("insurance reports (#55): coverage, benefits and verified, from the demo through the real gateway", async (t) => {
  const { gw, demo } = await stack(t);
  const o = demo.demo.office();
  const two = o.patplan.find((pp) => pp.Ordinal === 2);
  const cov = (await gw.runReport("insurance_coverage", { patient: two.PatNum })).rows;
  assert.equal(cov.length, 2);
  assert.deepEqual(cov.map((r) => r.Ordinal), [1, 2]);
  const c = cov[0];
  assert.ok(c.CarrierName && c.ElectID && c.Phone && c.SubscriberName && c.PatientsOnPlan >= 1);
  assert.ok(c.AnnualMax > 0 && c.DeductibleInd > 0 && c.Remaining <= c.AnnualMax && c.IsEstimate === true);
  assert.ok(!("PatNum" in c), "the patient is the input; no PatNum column");
  assert.ok((await gw.runReport("insurance_coverage", { patient: o.patient.find((p) => !o.patplan.some((pp) => pp.PatNum === p.PatNum)).PatNum })).rows.length === 0);

  const ben = (await gw.runReport("insurance_benefits", { plans: [c.PlanNum] })).rows;
  assert.ok(ben.some((b) => b.BenefitType === 1 && b.CovCatName && b.Percent >= 0), "coinsurance by category");
  assert.ok(ben.some((b) => b.BenefitType === 2 && b.CoverageLevel === 1), "individual deductible");
  assert.ok(ben.some((b) => b.BenefitType === 5 && b.MonetaryAmt > 0), "annual max");
  assert.ok(ben.every((b) => b.PlanNum === c.PlanNum));
  await assert.rejects(gw.runReport("insurance_benefits", {}), /plans and\/or patplans/);

  const ver = (await gw.runReport("insurance_verified", { patients: o.patplan.slice(0, 10).map((pp) => pp.PatNum) })).rows;
  assert.ok(ver.some((r) => r.LastVerified) && ver.some((r) => r.LastVerified === null));
  const day = (await gw.runReport("insurance_verified", { date: TODAY })).rows;
  assert.ok(day.length >= 5);
  await assert.rejects(gw.runReport("insurance_verified", {}), /patients or date/);
});

test("insurance_remaining has LastVerified from Open Dental's insverify (#60): recent, long ago, never", async (t) => {
  const { gw } = await stack(t);
  const rows = (await gw.runReport("insurance_remaining", {})).rows;
  const v = rows.map((r) => r.LastVerified);
  assert.ok(v.some((d) => d && d >= "2026-11-01"), "verified recently");
  assert.ok(v.some((d) => d && d < "2026-06-01"), "verified long ago");
  assert.ok(v.some((d) => d === null), "never verified (0001-01-01 counts as never)");
});

test("notes key (Smart Notes): reads the chart and writes notes only; plans, charting and other writes are refused", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const notes = createGatewayClient({ url: s.url, key: TEST_KEYS.notes });
  const procs = await notes.request("GET", "/procedurelogs", { params: { PatNum: 1003 } });
  assert.ok(Array.isArray(procs) && procs.length, "patient 1003 has procedures");
  assert.ok(procs.every((p) => Number(p.PatNum) === 1003));
  assert.ok((await notes.runReport("unsigned_notes", { count_only: "true" })).rows.length === 1);
  const done = procs.find((p) => p.ProcStatus === "C") || procs[0];
  const pn = await notes.request("POST", "/procnotes", { body: { PatNum: Number(done.PatNum), ProcNum: Number(done.ProcNum), Note: "Demo note", doAppendNote: "true" } });
  assert.ok(pn);
  for (const [m, path, body] of [
    ["POST", "/procedurelogs", { PatNum: 1003, ProcStatus: "TP", procCode: "D2740", ToothNum: "30" }],
    ["PUT", `/procedurelogs/${done.ProcNum}`, { ProcStatus: "C" }],
    ["DELETE", `/procedurelogs/${done.ProcNum}`],
    ["POST", "/treatplans", { PatNum: 1003 }],
    ["POST", "/appointments", { PatNum: 1003 }],
  ]) {
    await assert.rejects(notes.request(m, path, body ? { body } : {}), (e) => e.status === 403, `${m} ${path}`);
  }
  await assert.rejects(notes.runReport("production_by_provider", { from: "2026-11-01", to: "2026-11-30" }), (e) => e.status === 403);
  // dental-office-suite#6: the office's procedure buttons, for Treatment Planner and Smart Notes.
  const btn = (await notes.runReport("procedure_buttons", {})).rows;
  assert.deepEqual(btn.map((b) => b.Description), ["+ Crown + buildup", "Composite", "+ Implant"], "visible categories only, in order");
  assert.deepEqual(btn[0], { Category: "Restorative", Description: "+ Crown + buildup", Codes: ["D2740", "D2950"], AutoCodes: [] });
  assert.deepEqual(btn[1].AutoCodes, [{ Description: "Composite", Codes: ["D2391", "D2392"] }]);
  assert.deepEqual(btn[1].Codes, []);
  const voice = createGatewayClient({ url: s.url, key: TEST_KEYS.voice });
  assert.equal((await voice.runReport("procedure_buttons", {})).rows.length, 3, "Treatment Planner's key too");
});

test("insurance key (#54): reads and the listed insurance writes work on the demo; deletes, claims and payments are refused", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const ins = createGatewayClient({ url: s.url, key: TEST_KEYS.insurance });
  assert.ok((await ins.runReport("insurance_coverage", { patient: 1003 })).rows.length >= 1);
  const gw = ins; // the insurance key writes since the 8133 test (#56)
  const ca = await gw.request("POST", "/carriers", { body: { CarrierName: "ZZ Demo Carrier", ElectID: "99999", Phone: "(800) 555-0199" } });
  const plan = await gw.request("POST", "/insplans", { body: { CarrierNum: ca.CarrierNum, GroupName: "ZZ Demo Group", GroupNum: "Z-1", PlanType: "p" } });
  const sub = await gw.request("POST", "/inssubs", { body: { PlanNum: plan.PlanNum, Subscriber: 1003, SubscriberID: "ZZ1003", DateEffective: "2026-01-01" } });
  const pp = await gw.request("POST", "/patplans", { body: { PatNum: 1003, InsSubNum: sub.InsSubNum, Ordinal: 3, Relationship: "Self" } });
  assert.equal(pp.Relationship, "Self");
  const ben = await gw.request("POST", "/benefits", { body: { PlanNum: plan.PlanNum, BenefitType: "Limitations", CoverageLevel: "Individual", MonetaryAmt: 1500, TimePeriod: "CalendarYear" } });
  assert.equal((await gw.request("PUT", `/benefits/${ben.BenefitNum}`, { body: { MonetaryAmt: 1750 } })).MonetaryAmt, 1750);
  await gw.request("PUT", `/insplans/${plan.PlanNum}`, { body: { GroupNum: "Z-2" } });
  await gw.request("PUT", `/patplans/${pp.PatPlanNum}`, { body: { Ordinal: 2 } });
  await gw.request("POST", "/commlogs", { body: { PatNum: 1003, Note: "Benefits verified (demo).", CommDateTime: `${TODAY} 10:00:00` } });
  const cov = (await gw.runReport("insurance_coverage", { patient: 1003 })).rows;
  assert.ok(cov.some((r) => r.PlanNum === plan.PlanNum && r.AnnualMax === 1750 && r.GroupNum === "Z-2"));
  // Refused: deletes, claims, payments, and writes elsewhere.
  for (const [m, p] of [["DELETE", `/patplans/${pp.PatPlanNum}`], ["DELETE", `/benefits/${ben.BenefitNum}`], ["POST", "/claims"], ["POST", "/payments"], ["PUT", "/patients/1003"], ["POST", "/procedurelogs"]]) {
    await assert.rejects(gw.request(m, p, { body: {} }), (e) => e.status === 403, `${m} ${p}`);
  }
  // The demo refuses bad words and unknown fields, all or nothing.
  await assert.rejects(gw.request("PUT", `/patplans/${pp.PatPlanNum}`, { body: { Ordinal: 1, Relationship: "Cousin" } }), (e) => e.status === 400);
  assert.equal((await gw.request("GET", "/patplans", { query: { PatNum: 1003 } })).find((x) => x.PatPlanNum === pp.PatPlanNum).Ordinal, 2);
  // Module keys: the Dashboard's "insurance" module gets this preset.
  assert.equal(require("../gateway/module-keys").MODULE_PRESETS.insurance, "insurance");
});

test("unscheduled treatment (#66): a list cut at its limit says so; by-patient rows and totals agree with the full list", async (t) => {
  const { gw } = await stack(t);
  const full = (await gw.runReport("unscheduled_treatment", {})).rows;
  const cut = await gw.runReport("unscheduled_treatment", { limit: 5 });
  assert.equal(cut.rows.length, 5);
  assert.equal(cut.truncated, true);
  assert.equal((await gw.runReport("unscheduled_treatment", {})).truncated, false);
  const byPat = (await gw.runReport("unscheduled_by_patient", {})).rows;
  const tot = (await gw.runReport("unscheduled_totals", {})).rows[0];
  const pats = new Set(full.map((r) => r.PatNum));
  assert.equal(byPat.length, pats.size);
  assert.equal(tot.Patients, pats.size);
  assert.equal(tot.Procedures, full.length);
  assert.equal(tot.Total, Math.round(full.reduce((a, r) => a + r.Fee, 0) * 100) / 100);
  assert.ok(byPat.every((r) => Array.isArray(r.Codes) && r.Codes.length && r.OldestDateTP && r.Procedures >= 1));
  const big = (await gw.runReport("unscheduled_totals", { min_total: 1000 })).rows[0];
  assert.equal(big.Patients, byPat.filter((r) => r.Total >= 1000).length);
});

test("finder key (#65): adds call notes as commlogs and reads them back; nothing else writes", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const fin = createGatewayClient({ url: s.url, key: TEST_KEYS.finder });
  const { buildTools } = require("../core/tools");
  const add = buildTools(fin, { allowWrites: true }).find((x) => x.name === "od_add_commlog");
  const r = await add.run({ pat_num: 1003, note: "Treatment Finder call (by demo): Left voicemail", mode: "Phone", sent_or_received: "Sent" });
  assert.ok(JSON.stringify(r).includes("Left voicemail"));
  assert.ok((await fin.request("GET", "/commlogs", { params: { PatNum: 1003 } })).some((c) => /Left voicemail/.test(c.Note)));
  for (const [m, p] of [["PUT", "/commlogs/1"], ["DELETE", "/commlogs/1"], ["POST", "/appointments"], ["PUT", "/patients/1003"]]) {
    await assert.rejects(fin.request(m, p, { body: {} }), (e) => e.status === 403, `${m} ${p}`);
  }
});

test("providers.json lists the demo's providers after switching to the demo (#68)", async (t) => {
  const { createControl } = require("../gateway/control");
  const demo = await startDemoOpenDental({ port: 0, today: TODAY });
  t.after(() => demo.close());
  const root = tmp(t);
  const configDir = path.join(root, "gateway");
  const modulesDir = path.join(root, "module-settings");
  fs.mkdirSync(configDir);
  fs.mkdirSync(path.join(modulesDir, "gateway"), { recursive: true });
  // The demo switch: the address only, no keys (real createClient, real demo).
  fs.writeFileSync(path.join(configDir, ".env"), `OD_BASE_URL=${demo.url}\n`);
  const c = createControl({ configDir, modulesDir, env: {}, log: () => {} });
  assert.equal(await c.writeProviders(), true);
  const out = JSON.parse(fs.readFileSync(path.join(modulesDir, "gateway", "providers.json"), "utf8"));
  assert.deepEqual(out.providers.map((p) => p.abbr).sort(), ["DDS1", "HYG1", "HYG2"]);
});

test("unscheduled reports (#73): code_prefixes keeps only those codes, in SQL and in the demo; bad prefixes are refused", async (t) => {
  const { gw } = await stack(t);
  const { buildReport } = require("../core/reports");
  const full = (await gw.runReport("unscheduled_treatment", {})).rows;
  const d2 = full.filter((r) => r.ProcCode.startsWith("D2"));
  assert.ok(d2.length && d2.length < full.length, "the demo has restorative and other planned work");
  const byPat = (await gw.runReport("unscheduled_by_patient", { code_prefixes: ["d2"] })).rows;
  assert.equal(byPat.length, new Set(d2.map((r) => r.PatNum)).size);
  assert.ok(byPat.every((r) => r.Codes.every((c) => c.startsWith("D2"))));
  const tot = (await gw.runReport("unscheduled_totals", { code_prefixes: ["D2"] })).rows[0];
  assert.equal(tot.Procedures, d2.length);
  assert.equal(tot.Total, Math.round(d2.reduce((a, r) => a + r.Fee, 0) * 100) / 100);
  const two = (await gw.runReport("unscheduled_treatment", { code_prefixes: ["D27", "D29"] })).rows;
  assert.ok(two.every((r) => /^D2[79]/.test(r.ProcCode)));
  // The real SQL: one LIKE per checked prefix, never the caller's text.
  const sql = buildReport("unscheduled_by_patient", { code_prefixes: ["D60", "D61"] });
  assert.match(sql, /\(pc\.ProcCode LIKE 'D60%' OR pc\.ProcCode LIKE 'D61%'\)/);
  for (const bad of [["D2%"], ["D2' OR 1=1"], ["2"], ["D12345"], []]) {
    await assert.rejects(gw.runReport("unscheduled_by_patient", { code_prefixes: bad }), (e) => /code_prefixes/.test(e.message), JSON.stringify(bad));
  }
});

test("goals_by_day (#76) adds up to daysheet_goals for each day; at most 93 days", async (t) => {
  const { gw } = await stack(t);
  const from = "2026-11-23", to = "2026-12-04";
  const rows = (await gw.runReport("goals_by_day", { from, to })).rows;
  assert.ok(rows.length > 0);
  for (const d of [...new Set(rows.map((r) => r.Date))]) {
    const one = (await gw.runReport("daysheet_goals", { date: d })).rows;
    assert.deepEqual(rows.filter((r) => r.Date === d).map(({ Date, ...r }) => r), one, d);
  }
  await assert.rejects(gw.runReport("goals_by_day", { from: "2026-01-01", to: "2026-06-30" }), /93 days/);
});

test("recall_totals and reappointment_rate (#80): counts only, and they add up", async (t) => {
  const { gw } = await stack(t);
  const r = (await gw.runReport("recall_totals", {})).rows[0];
  assert.deepEqual(Object.keys(r), ["AsOf", "PatientsWithRecall", "DueOrOverdue", "DueWithAppointment", "DueWithoutAppointment", "OverdueOver6Months", "WithFutureAppointment"]);
  assert.ok(r.PatientsWithRecall > 0 && r.DueOrOverdue > 0);
  assert.equal(r.DueWithAppointment + r.DueWithoutAppointment, r.DueOrOverdue);
  assert.ok(r.OverdueOver6Months <= r.DueOrOverdue);
  const everyone = (await gw.runReport("recall_totals", { seen_within_months: 0 })).rows[0];
  assert.ok(everyone.PatientsWithRecall >= r.PatientsWithRecall);
  const re = (await gw.runReport("reappointment_rate", { from: "2026-06-01", to: "2026-11-30" })).rows[0];
  assert.ok(re.HygieneVisits > 0 && re.Reappointed > 0 && re.Reappointed < re.HygieneVisits, JSON.stringify(re));
  assert.equal(re.ReappointmentRate, Math.round((re.Reappointed / re.HygieneVisits) * 1000) / 10);
});

test("staff_hours (#79): one row per day with hours and how many clocked in, never names", async (t) => {
  const { gw } = await stack(t);
  const rows = (await gw.runReport("staff_hours", { from: "2026-11-01", to: "2026-11-30" })).rows;
  assert.ok(rows.length >= 12);
  for (const r of rows) {
    assert.deepEqual(Object.keys(r), ["Date", "Hours", "Employees"]);
    assert.ok(r.Employees >= 1 && r.Employees <= 5 && r.Hours > 0 && r.Hours <= r.Employees * 10, JSON.stringify(r));
  }
  assert.ok(!JSON.stringify(rows).includes("fake"), "no names");
});

test("plan_status and daily_wins (#77): discuss / schedule / declined by date, and a day's totals", async (t) => {
  const { gw } = await stack(t);
  const all = (await gw.runReport("unscheduled_by_patient", {})).rows.slice(0, 40).map((r) => r.PatNum);
  const rows = (await gw.runReport("plan_status", { patients: all })).rows;
  assert.ok(rows.length >= all.length);
  assert.ok(rows.every((r) => ["discuss", "schedule", "declined"].includes(r.Status)));
  assert.ok(rows.some((r) => r.Status === "schedule") && rows.some((r) => r.Status === "discuss"));
  for (const r of rows.filter((x) => x.Status === "schedule")) assert.ok(r.LastVisit && r.OldestDateTP < r.LastVisit);
  // Same procedures as unscheduled_by_patient, just split.
  const byPat = (await gw.runReport("unscheduled_by_patient", { patients: all })).rows;
  for (const p of byPat) assert.equal(rows.filter((r) => r.PatNum === p.PatNum).reduce((a, r) => a + r.Procedures, 0), p.Procedures);
  await assert.rejects(gw.runReport("plan_status", {}), /patients/);
  const day = (await gw.runReport("production_by_day", { from: "2026-11-01", to: "2026-11-30" })).rows.find((r) => r.GrossProduction > 0).ProcDate;
  const w = (await gw.runReport("daily_wins", { date: day })).rows[0];
  assert.equal(w.Production, (await gw.runReport("production_by_day", { from: day, to: day })).rows[0].GrossProduction);
  assert.ok(w.ScheduledProcedures >= 0 && w.SameDayProcedures >= 0 && w.NewPatients >= 0);
});

test("the Daysheet and Practice Numbers keys can run their new reports (#76, #77, #79, #80); nothing more", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const ds = createGatewayClient({ url: s.url, key: TEST_KEYS.daysheet });
  const num = createGatewayClient({ url: s.url, key: TEST_KEYS.numbers });
  const range = { from: "2026-11-01", to: "2026-11-30" };
  assert.ok((await ds.runReport("goals_by_day", range)).rows.length);
  assert.ok((await ds.runReport("daily_wins", { date: "2026-11-30" })).rows.length);
  assert.ok(Array.isArray((await ds.runReport("plan_status", { patients: [1003] })).rows));
  for (const [n, p] of [["goals_by_day", range], ["staff_hours", range], ["recall_totals", {}], ["reappointment_rate", range]]) assert.ok((await num.runReport(n, p)).rows.length, n);
  await assert.rejects(num.runReport("plan_status", { patients: [1003] }), (e) => e.status === 403);
  await assert.rejects(ds.runReport("staff_hours", range), (e) => e.status === 403);
});

test("next_openings (#75): free production, filling and hygiene time, never over an appointment or a blockout", async (t) => {
  const { gw, demo } = await stack(t);
  const rows = (await gw.runReport("next_openings", { count: 50 })).rows;
  const kinds = new Set(rows.map((r) => r.Kind));
  for (const k of ["production", "filling", "hygiene"]) assert.ok(kinds.has(k), k);
  const o = demo.demo.office();
  const m = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  for (const r of rows) {
    assert.ok(r.Date >= TODAY && r.Minutes >= (r.Kind === "hygiene" ? 60 : 30) && m(r.End) - m(r.Start) === r.Minutes, JSON.stringify(r));
    for (const a of o.appointment.filter((a) => [1, 2, 4].includes(a.AptStatus) && a.Op === r.OpNum && a.AptDateTime.slice(0, 10) === r.Date)) {
      const as = m(a.AptDateTime.slice(11)), ae = as + a.Pattern.length * 5;
      assert.ok(ae <= m(r.Start) || as >= m(r.End), `overlaps appointment ${a.AptNum}: ${JSON.stringify(r)}`);
    }
  }
  // The first of each kind comes first, in date order; count limits each kind.
  const few = (await gw.runReport("next_openings", {})).rows;
  for (const k of kinds) assert.ok(few.filter((r) => r.Kind === k).length <= 3);
  const fillOnly = (await gw.runReport("next_openings", { production_types: ["NONE"], filling_types: ["PRODUCTION"] })).rows;
  assert.ok(!fillOnly.some((r) => r.Kind === "production") && fillOnly.some((r) => r.Kind === "filling"));
  await assert.rejects(gw.runReport("next_openings", { production_types: ["PROD'; DROP"] }), /production_types/);
});

test("finder_counts (#87): the quick-pick counts match the lists they open", async (t) => {
  const { gw } = await stack(t);
  const c = (await gw.runReport("finder_counts", {})).rows[0];
  const nf = (await gw.runReport("no_future_appointment", { limit: 5000 })).rows;
  const ro = (await gw.runReport("recall_overdue", { limit: 5000 })).rows;
  const ir = (await gw.runReport("insurance_remaining", { limit: 5000 })).rows;
  assert.equal(c.NoFuture, nf.length);
  assert.equal(c.RecallOverdue, new Set(ro.map((r) => r.PatNum)).size);
  assert.equal(c.BenefitsLeft, ir.filter((r) => r.AnnualMax !== null && r.Remaining > 0).length);
  assert.ok(c.NoFuture > 0 && c.RecallOverdue > 0 && c.BenefitsLeft > 0);
});

test("Practice Numbers reports (#82): hours per employee, case acceptance, new patients by source, visit counts", async (t) => {
  const { gw } = await stack(t);
  const range = { from: "2026-06-01", to: "2026-11-30" };
  // Hours per employee add up to staff_hours; first names only.
  const emp = (await gw.runReport("staff_hours_by_employee", range)).rows;
  const days = (await gw.runReport("staff_hours", range)).rows;
  assert.equal(emp.length, 5);
  assert.ok(Math.abs(emp.reduce((a, r) => a + r.Hours, 0) - days.reduce((a, r) => a + r.Hours, 0)) < 0.1);
  for (const r of emp) assert.deepEqual(Object.keys(r), ["EmployeeNum", "FName", "IsHidden", "Hours"]);
  // Case acceptance: the parts add up to what was planned.
  const ca = (await gw.runReport("case_acceptance", range)).rows;
  assert.ok(ca.length && ca[0].Planned > 0);
  for (const r of ca) {
    assert.equal(r.Completed + r.Scheduled + r.Unscheduled, r.Planned);
    assert.equal(r.UnscheduledSchedule + r.UnscheduledDiscuss, r.Unscheduled);
    assert.ok(r.SameDay <= r.Completed);
    assert.ok(Math.abs(r.CompletedAmount + r.ScheduledAmount + r.UnscheduledAmount - r.PlannedAmount) < 0.05);
  }
  // #111: by month, and only big cases; the months add up to the provider totals.
  const sumOf = (rows, k) => Math.round(rows.reduce((t, r) => t + r[k], 0) * 100) / 100;
  const caM = (await gw.runReport("case_acceptance", { ...range, by: "month" })).rows;
  assert.ok(caM.length && caM.every((r) => /^\d{4}-\d{2}$/.test(r.Month) && !("ProvNum" in r)));
  assert.equal(sumOf(caM, "Planned"), sumOf(ca, "Planned"));
  assert.ok(Math.abs(sumOf(caM, "PlannedAmount") - sumOf(ca, "PlannedAmount")) < 0.05);
  const caBig = (await gw.runReport("case_acceptance", { ...range, min_amount: 1500 })).rows;
  assert.ok(sumOf(caBig, "Planned") > 0 && sumOf(caBig, "Planned") < sumOf(ca, "Planned"), "big cases are a part of all cases");
  const caHuge = (await gw.runReport("case_acceptance", { ...range, min_amount: 99999999 })).rows;
  assert.equal(caHuge.length, 0);
  const re1 = (await gw.runReport("reappointment_rate", range)).rows[0];
  const reM = (await gw.runReport("reappointment_rate", { ...range, by: "month" })).rows;
  assert.ok(reM.length && reM.every((r) => /^\d{4}-\d{2}$/.test(r.Month)));
  assert.equal(sumOf(reM, "HygieneVisits"), re1.HygieneVisits);
  assert.equal(sumOf(reM, "Reappointed"), re1.Reappointed);
  const net = (await gw.runReport("net_production_by_month", { from: "2026-01-01", to: "2026-11-30" })).rows;
  assert.equal(net.length, 11, "every month gets a row");
  assert.deepEqual(Object.keys(net[0]), ["Month", "Gross", "Adjustments", "WriteOffs", "Net"]);
  for (const r of net) assert.ok(Math.abs(r.Gross + r.Adjustments - r.WriteOffs - r.Net) < 0.011);
  const pbm = (await gw.runReport("production_by_month", { from: "2026-01-01", to: "2026-11-30" })).rows;
  assert.ok(Math.abs(sumOf(net, "Gross") - sumOf(pbm, "GrossProduction")) < 0.05, "Gross matches production_by_month");
  await assert.rejects(gw.runReport("net_production_by_month", { from: "2023-01-01", to: "2026-11-30" }), /36 months/);
  // #130: exams on hygiene visits, by the doctor, totals only.
  const he = (await gw.runReport("hygiene_exams", { from: "2026-01-01", to: "2026-11-30" })).rows;
  assert.ok(he.length && he.every((r) => r.ProvNum === 1 && r.ExamCount > 0 && r.ExamFees > 0), "only the dentist (hygienists are left out)");
  assert.deepEqual(Object.keys(he[0]), ["ProvNum", "ExamCount", "ExamFees"]);
  const heM = (await gw.runReport("hygiene_exams", { from: "2026-01-01", to: "2026-11-30", by: "month" })).rows;
  assert.ok(heM.length && heM.every((r) => /^\d{4}-\d{2}$/.test(r.Month)));
  assert.equal(heM.reduce((t, r) => t + r.ExamCount, 0), he.reduce((t, r) => t + r.ExamCount, 0), "the months add up");
  const onlyCleanings = (await gw.runReport("hygiene_exams", { from: "2026-01-01", to: "2026-11-30", hygiene_procs: ["D1120"] })).rows;
  assert.ok(onlyCleanings.reduce((t, r) => t + r.ExamCount, 0) <= he[0].ExamCount, "fewer hygiene codes, fewer visits");

  // New patients by source: never a patient's or private person's name.
  const src = (await gw.runReport("new_patients_by_source", { from: "2025-01-01", to: "2026-12-31" })).rows;
  const names = src.map((r) => r.Source);
  assert.ok(names.includes("Patient referral") && names.includes("Other person") && names.includes("WORD OF MOUTH") && names.includes("Unknown"), names.join("|"));
  assert.ok(names.includes("Dana Rivera (fake)"), "a referring doctor is named");
  assert.ok(!names.some((n) => /Neighbor|Sam\b/.test(n)), "never another person's name");
  const np = (await gw.runReport("new_patients", { from: "2025-01-01", to: "2026-12-31" })).rows;
  assert.ok(src.reduce((a, r) => a + r.Patients, 0) >= 1);
  assert.ok(np);
  // Visit counts: the office row and provider rows per day.
  const vc = (await gw.runReport("visit_counts", { from: "2026-11-01", to: "2026-11-30" })).rows;
  const office = vc.filter((r) => r.ProvNum === 0);
  assert.ok(office.length > 5);
  for (const o of office) {
    const provRows = vc.filter((r) => r.Date === o.Date && r.ProvNum !== 0);
    assert.ok(provRows.length >= 1 && provRows.every((r) => r.Visits <= o.Visits), o.Date);
  }
});

test("Patients tab reports (#95): new patients by month/provider, retention, acceptance, patients seen, patient flow", async (t) => {
  const s = await stack(t);
  const { gw } = s;
  const yr = { from: "2025-12-01", to: "2026-11-30" };
  const bySrc = (await gw.runReport("new_patients_by_source", yr)).rows;
  const byMonth = (await gw.runReport("new_patients_by_month", yr)).rows;
  assert.equal(byMonth.reduce((a, r) => a + r.Patients, 0), bySrc.reduce((a, r) => a + r.Patients, 0), "months add up to the year");
  assert.ok(byMonth.every((r) => /^\d{4}-\d{2}$/.test(r.Month)));
  assert.ok(!byMonth.some((r) => /Neighbor|Sam\b/.test(r.Source)), "never another person's name");
  const total = bySrc.reduce((a, r) => a + r.Patients, 0);
  const ret = (await gw.runReport("new_patient_retention", yr)).rows[0];
  assert.equal(ret.NewPatients, total);
  assert.equal(ret.Eligible + ret.NotEligibleYet, ret.NewPatients);
  assert.ok(ret.ReturnedHygieneEligible <= ret.ReturnedHygiene && ret.ReturnedHygiene <= ret.NewPatients && ret.Months === 6);
  const prov = (await gw.runReport("new_patients_by_provider", yr)).rows;
  assert.equal(prov.reduce((a, r) => a + r.Patients, 0), total);
  assert.ok(prov.every((r) => r.FirstVisitProduction <= r.Production + 0.01));
  const acc = (await gw.runReport("new_patient_acceptance", yr)).rows[0];
  assert.equal(acc.Completed + acc.Scheduled + acc.Unscheduled, acc.Planned);
  assert.ok(acc.Patients <= total);
  const seen = (await gw.runReport("patients_seen", { from: "2026-11-01", to: "2026-11-30" })).rows[0];
  const daily = (await gw.runReport("visit_counts", { from: "2026-11-01", to: "2026-11-30" })).rows.filter((r) => r.ProvNum === 0);
  assert.equal(seen.Visits, daily.reduce((a, r) => a + r.Visits, 0), "same visits as visit_counts");
  assert.ok(seen.Patients <= daily.reduce((a, r) => a + r.Patients, 0) && seen.Patients > 0);
  const flow = (await gw.runReport("patient_flow", { from: "2026-06-01", to: "2026-11-30" })).rows;
  assert.deepEqual(flow.map((r) => r.Month), ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
  for (const r of flow) assert.equal(r.Net, r.New + r.Returned - r.Lost);
  assert.ok(flow.every((r) => r.Active > 0 && r.LapseMonths === 18));
  const f12 = (await gw.runReport("patient_flow", { from: "2026-11-01", to: "2026-11-30", lapse_months: 12 })).rows[0];
  assert.ok(f12.Active <= flow[5].Active, "a shorter window counts fewer as active");
  // #102: the Daysheet's recall check for one day's patients.
  const o = s.demo.demo.office();
  const someone = o.recall.find((r) => !r.IsDisabled && r.DateDue > "1880");
  const pats = [...new Set([someone.PatNum, ...o.patient.slice(0, 20).map((p) => p.PatNum)])];
  const rc = (await gw.runReport("recall_for_patients", { patients: pats, date: "2026-11-16" })).rows;
  assert.equal(rc.length, pats.length, "one row per patient");
  assert.deepEqual(Object.keys(rc[0]), ["PatNum", "RecallType", "RecallDue", "NextVisit"]);
  assert.ok(rc.some((r) => r.RecallDue && ["Prophy", "Child Prophy", "Perio"].includes(r.RecallType)));
  assert.ok(rc.every((r) => !r.NextVisit || r.NextVisit.slice(0, 10) > "2026-11-16"));
  await assert.rejects(gw.runReport("recall_for_patients", { date: "2026-11-16" }));

  // #99: the 36 months it promises, in one go.
  const long = (await gw.runReport("patient_flow", { from: "2024-01-01", to: "2026-12-31" })).rows;
  assert.equal(long.length, 36);
  assert.deepEqual(long.slice(29, 35), flow);
});

test("module id planner (Treatment Planner, was Voice Charting) gets the voice preset", () => {
  const { MODULE_PRESETS } = require("../gateway/module-keys");
  assert.equal(MODULE_PRESETS.planner, "voice");
  assert.equal(MODULE_PRESETS["treatment-planner"], "voice");
  assert.equal(MODULE_PRESETS.voice, "voice");
});

test("sign_note (dental-office-suite#5): the note's own provider, the text they saw, done work only; the note says who signed; signing any other way is refused", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const notes = createGatewayClient({ url: s.url, key: TEST_KEYS.notes });
  const o = s.office();
  const done = o.procedurelog.find((p) => p.ProcStatus === 2 && p.ProvNum === 1);
  const plan = o.procedurelog.find((p) => p.ProcStatus === 1 && p.ProvNum === 1);
  const text = "Tooth #30: crown seated, occlusion checked.";
  await notes.request("POST", "/procnotes", { body: { PatNum: done.PatNum, ProcNum: done.ProcNum, Note: text } });
  const base = { PatNum: done.PatNum, ProcNum: done.ProcNum, ProvNum: 1, login: "avery", shownNote: text };
  const refused = async (body, code, re) =>
    assert.rejects(notes.action("sign_note", body), (e) => e.status === code && (!re || re.test(e.message)), JSON.stringify(body).slice(0, 80));

  // Signing in the pass-through is refused, for every key that may write notes.
  await assert.rejects(notes.request("POST", "/procnotes", { body: { PatNum: done.PatNum, ProcNum: done.ProcNum, Note: text, isSigned: "true" } }), (e) => e.status === 403 && /sign_note/.test(e.message));
  const voice = createGatewayClient({ url: s.url, key: TEST_KEYS.voice });
  await assert.rejects(voice.request("POST", "/procedurelogs/GroupNote", { body: { PatNum: done.PatNum, Note: "x", ProcNums: [done.ProcNum], isSigned: true } }), (e) => e.status === 403);
  await assert.rejects(voice.action("sign_note", base), (e) => e.status === 403, "only the notes key signs");

  await refused({ ...base, ProvNum: 2 }, 403, /own provider/);
  await refused({ ...base, PatNum: done.PatNum + 1 }, 403, /different patient/);
  await refused({ ...base, shownNote: text + " Extra." }, 409, /changed since it was shown/);
  await refused({ ...base, login: "" }, 400);
  if (plan) await refused({ ...base, PatNum: plan.PatNum, ProcNum: plan.ProcNum }, 403, /never treatment plans/);
  assert.ok(!o.procnote.some((n) => n.ProcNum === done.ProcNum && n.Signature), "nothing signed yet");

  const r = (await notes.action("sign_note", base)).signed;
  assert.match(r.attestation, /^Reviewed and signed by Dr\. Avery Demo, DDS, \d\d\/\d\d\/\d{4} \d{1,2}:\d\d (AM|PM) \(Smart Notes, signed in as avery\)$/);
  assert.equal(r.note, `${text}\n${r.attestation}`);
  assert.match(r.signature, /^Digitally Signed by Demo Developer/);
  const latest = o.procnote.filter((n) => n.ProcNum === done.ProcNum).sort((a, b) => b.ProcNoteNum - a.ProcNoteNum)[0];
  assert.ok(latest.Signature && latest.Note.endsWith(r.attestation));
  await refused(base, 409, /changed since it was shown|already signed/);
  await refused({ ...base, shownNote: r.note }, 409, /already signed/);

  // A group note (dental-office-suite#5 live test): Open Dental refuses POST /procnotes for it,
  // so sign_note writes it through PUT /procedurelogs/{ProcNum}/GroupNote. With "Procedure Group
  // Notes aggregate" on (TDC), making the group note moves the procedure's note into it.
  const gtext = "Visit: crown seated #30, occlusion adjusted, patient pleased.";
  const g = await notes.request("POST", "/procedurelogs/GroupNote", { body: { PatNum: done.PatNum, Note: gtext, ProcNums: [done.ProcNum], ProvNum: 1, isSigned: "false" } });
  const gnum = Number(g.ProcNum);
  const gshown = (await notes.request("GET", "/procedurelogs/GroupNotes", { params: { PatNum: done.PatNum } })).find((x) => Number(x.ProcNum) === gnum).Note;
  assert.ok(gshown.endsWith(gtext) && gshown.length > gtext.length, "the procedure's note went into the group note");
  await assert.rejects(notes.request("POST", "/procnotes", { body: { PatNum: done.PatNum, ProcNum: gnum, Note: "x" } }), (e) => /GroupNote/.test(e.message), "like Open Dental");
  const gs = (await notes.action("sign_note", { ...base, ProcNum: gnum, shownNote: gshown })).signed;
  assert.equal(gs.note, `${gshown.replace(/\r\n/g, "\n")}\n${gs.attestation}`, "exactly the text shown, signed");
  assert.match(gs.signature, /^Digitally Signed by Demo Developer/);
  const listed = await notes.request("GET", "/procedurelogs/GroupNotes", { params: { PatNum: done.PatNum } });
  assert.equal(listed.find((x) => Number(x.ProcNum) === gnum).isSigned, "true");
  assert.deepEqual(listed.find((x) => Number(x.ProcNum) === gnum).ProcNums, [done.ProcNum]);
  const gl = o.procnote.filter((n) => n.ProcNum === gnum).sort((a, b) => b.ProcNoteNum - a.ProcNoteNum)[0];
  assert.ok(gl.Signature && gl.Note.endsWith(gs.attestation), "signed in Open Dental");
  await assert.rejects(notes.action("sign_note", { ...base, ProcNum: gnum, shownNote: gs.note }), (e) => e.status === 409 && /already signed/.test(e.message));

  // The live failure (2026-12-14): an attached procedure got a note of its own after the group
  // note was made. Signing would put that text in front, so it is refused before any write.
  const g2text = "Second visit note.";
  const g2 = Number((await notes.request("POST", "/procedurelogs/GroupNote", { body: { PatNum: done.PatNum, Note: g2text, ProcNums: [done.ProcNum], ProvNum: 1, isSigned: "false" } })).ProcNum);
  await notes.request("POST", "/procnotes", { body: { PatNum: done.PatNum, ProcNum: done.ProcNum, Note: "Remark written on the procedure later.", isSigned: "false" } });
  const g2notes = o.procnote.filter((n) => n.ProcNum === g2).length;
  await assert.rejects(notes.action("sign_note", { ...base, ProcNum: g2, shownNote: g2text }), (e) => e.status === 403 && /Procedure \d+ in this group note has a note of its own/.test(e.message) && /aggregate/.test(e.message));
  assert.equal(o.procnote.filter((n) => n.ProcNum === g2).length, g2notes, "nothing written");
  // An office without "aggregate": the procedure's note stays out of the group note, so it signs.
  o.prefs.ProcGroupNoteDoesAggregate = "0";
  const g2s = (await notes.action("sign_note", { ...base, ProcNum: g2, shownNote: g2text })).signed;
  assert.equal(g2s.note, `${g2text}\n${g2s.attestation}`);
  o.prefs.ProcGroupNoteDoesAggregate = "1";
  // A PUT can never carry isSigned: on a group note "false" would clear the signature.
  const { asksToSign } = require("../core/sign-note");
  assert.equal(asksToSign({ Note: "x", isSigned: "false" }, "PUT"), true);
  assert.equal(asksToSign({ Note: "x", isSigned: "false" }, "POST"), false);
  assert.equal(asksToSign({ Note: "x" }, "PUT"), false);
});

test("reference lists (#129): a key without its own maxRows still reads the whole code list; patient lists keep the cap", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const o = s.office();
  // More codes than the gateway-wide row cap (1,000 in an office, 5,000 on this demo), the office's own N-code last.
  const base = Math.max(...o.procedurecode.map((c) => c.CodeNum)) + 1;
  for (let i = 0; i < 5100; i++) o.procedurecode.push({ CodeNum: base + i, ProcCode: `Z${String(i).padStart(4, "0")}`, Descript: "Filler code", AbbrDesc: "Filler", ProcCat: 0, TreatArea: 1, IsHygiene: 0, NoBillIns: 0 });
  o.procedurecode.push({ CodeNum: base + 5100, ProcCode: "N2740", Descript: "Crown seat (office code)", AbbrDesc: "Seat", ProcCat: 0, TreatArea: 1, IsHygiene: 0, NoBillIns: 1 });
  const voice = createGatewayClient({ url: s.url, key: TEST_KEYS.voice });
  const { rows, truncated } = await voice.getAll("/procedurecodes", {}, { allRows: true });
  assert.equal(truncated, false);
  assert.ok(rows.some((c) => c.ProcCode === "N2740"), "the office's own code past row 1,000");
  // The connector's code check finds it too, through the planner's key.
  const { buildClinicalTools } = require("../core/clinical-tools");
  const tools = buildClinicalTools(voice, { allowChartChanges: false });
  const look = tools.find((x) => x.name === "od_lookup_procedure_code");
  const r = await look.run({ query: "N2740" });
  assert.match(JSON.stringify(r), /N2740/);
});

test("autonotes_install (#138): dry run first, adds only missing TDC prompts, folders and Auto Notes, never changes or deletes", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const notes = createGatewayClient({ url: s.url, key: TEST_KEYS.notes });
  const o = s.office();
  const set = {
    prompts: [
      { Descript: "TDC Test Shade", ControlType: "OneResponse", ControlLabel: "Shade", ControlOptions: "A1\nA2\nA3", fill: "smart notes only" },
      { Descript: "TDC Test Teeth", ControlType: "MultiResponse", ControlLabel: "Teeth", ControlOptions: "3\r\n14\r\n30" },
      { Descript: "TDC Test Remarks", ControlType: "Text", ControlLabel: "Remarks" },
    ],
    autonotes: [
      { AutoNoteName: "TDC Test Composite", folder: "TDC Test Restorative", MainText: 'Composite on [Prompt:"TDC Test Teeth"], shade [Prompt:"TDC Test Shade"].\n[Prompt:"TDC Test Remarks"]', codes: ["D2391"] },
      { AutoNoteName: "TDC Test Plain", MainText: 'Tooth [Prompt:"Tooth"] checked.' },
    ],
  };
  const before = { notes: o.autonote.length, controls: o.autonotecontrol.length, defs: o.definition.length };

  // Only Smart Notes' key; never through the pass-through.
  await assert.rejects(createGatewayClient({ url: s.url, key: TEST_KEYS.voice }).action("autonotes_install", set), (e) => e.status === 403);
  await assert.rejects(notes.request("POST", "/autonotes", { body: { AutoNoteName: "TDC X", MainText: "x" } }), (e) => e.status === 403);

  const dry = (await notes.action("autonotes_install", set)).autonotes;
  assert.equal(dry.mode, "dry_run");
  assert.deepEqual(dry.counts, { folders: 1, prompts: 3, autonotes: 2 });
  assert.equal(dry.canCreateFolders, true);
  assert.deepEqual({ notes: o.autonote.length, controls: o.autonotecontrol.length, defs: o.definition.length }, before, "a dry run writes nothing");

  const refused = async (body, re) => assert.rejects(notes.action("autonotes_install", { ...body, install: true }), (e) => e.status === 400 && re.test(e.message), JSON.stringify(body).slice(0, 120));
  await refused({ ...set, prompts: [...set.prompts, { Descript: "Shade 2", ControlType: "Text", ControlLabel: "x" }] }, /must start with "TDC "/);
  await refused({ ...set, prompts: [{ ...set.prompts[0], ControlType: "Checkbox" }, ...set.prompts.slice(1)] }, /ControlType/);
  await refused({ ...set, prompts: [...set.prompts, { Descript: "TDC Post-op Check", ControlType: "Text", ControlLabel: "x" }] }, /letters, numbers, underscores and spaces/);
  await refused({ ...set, prompts: [{ ...set.prompts[0], ControlOptions: "" }, ...set.prompts.slice(1)] }, /ControlOptions is missing/);
  await refused({ ...set, prompts: set.prompts.slice(1) }, /TDC Test Shade/);
  await refused({ ...set, autonotes: [...set.autonotes, set.autonotes[1]] }, /twice/);
  await refused({ ...set, autonotes: [{ ...set.autonotes[0], folder: "Restorative" }] }, /Folder "Restorative" isn't in Open Dental/);
  await refused({ prompts: set.prompts }, /Send/);
  assert.equal(o.autonote.length, before.notes, "nothing written when the set is refused");

  const done = (await notes.action("autonotes_install", { ...set, install: true })).autonotes;
  assert.equal(done.mode, "install");
  assert.deepEqual(done.created, { folders: ["TDC Test Restorative"], prompts: ["TDC Test Shade", "TDC Test Teeth", "TDC Test Remarks"], autonotes: ["TDC Test Composite", "TDC Test Plain"] });
  const folder = o.definition.find((d) => d.Category === 41 && d.ItemName === "TDC Test Restorative");
  const comp = o.autonote.find((r) => r.AutoNoteName === "TDC Test Composite");
  assert.equal(comp.Category, folder.DefNum);
  assert.equal(comp.MainText, 'Composite on [Prompt:"TDC Test Teeth"], shade [Prompt:"TDC Test Shade"].\r\n[Prompt:"TDC Test Remarks"]', "Open Dental line breaks");
  assert.equal(o.autonotecontrol.find((r) => r.Descript === "TDC Test Shade").ControlOptions, "A1\r\nA2\r\nA3");
  assert.equal(o.autonote.find((r) => r.AutoNoteName === "TDC Test Plain").Category, 0);

  // Again: nothing new. A changed TDC note already in Open Dental is reported, not changed.
  comp.MainText = "Edited by hand in Open Dental.";
  const again = (await notes.action("autonotes_install", { ...set, install: true })).autonotes;
  assert.deepEqual(again.created, { folders: [], prompts: [], autonotes: [] });
  assert.deepEqual(again.prompts.same, ["TDC Test Shade", "TDC Test Teeth", "TDC Test Remarks"]);
  assert.deepEqual(again.autonotes.differs, [{ name: "TDC Test Composite", fields: ["MainText"], num: comp.AutoNoteNum }]);
  assert.equal(comp.MainText, "Edited by hand in Open Dental.");

  // #449: update: true replaces the text of TDC ones that differ (dry run first), nothing else.
  const shade = o.autonotecontrol.find((r) => r.Descript === "TDC Test Shade");
  shade.ControlOptions = "A1\r\nA2";
  const upDry = (await notes.action("autonotes_install", { ...set, update: true })).autonotes;
  assert.deepEqual([upDry.mode, upDry.update, upDry.updateCounts], ["dry_run", true, { prompts: 1, autonotes: 1 }]);
  assert.equal(comp.MainText, "Edited by hand in Open Dental.", "a dry run changes nothing");
  const up = (await notes.action("autonotes_install", { ...set, update: true, install: true })).autonotes;
  assert.deepEqual(up.updated, { prompts: ["TDC Test Shade"], autonotes: ["TDC Test Composite"] });
  assert.equal(comp.MainText, 'Composite on [Prompt:"TDC Test Teeth"], shade [Prompt:"TDC Test Shade"].\r\n[Prompt:"TDC Test Remarks"]');
  assert.equal(shade.ControlOptions, "A1\r\nA2\r\nA3");
  const crown = o.autonote.find((r) => r.AutoNoteName === "Crown prep");
  assert.ok(crown.MainText.startsWith("Crown prep #"), "non-TDC notes untouched");
  const settled = (await notes.action("autonotes_install", { ...set, update: true })).autonotes;
  assert.deepEqual(settled.updateCounts, { prompts: 0, autonotes: 0 });
  assert.equal(o.autonote.length, before.notes + 2);
  assert.ok(o.autonote.some((r) => r.AutoNoteName === "Crown prep"), "the office's own notes are untouched");

  // An existing folder under any name (Ryan, 2026-12-14: the office's "Smart Notes" folder): used, never made or renamed.
  const sn = { DefNum: 9504, Category: 41, ItemName: "Smart Notes", ItemValue: "", ItemOrder: 0, IsHidden: "false" };
  o.definition.push(sn);
  const defs = o.definition.length;
  const inSn = { prompts: set.prompts, autonotes: [{ AutoNoteName: "TDC Test In Folder", folder: "Smart Notes", MainText: 'Shade [Prompt:"TDC Test Shade"].' }] };
  const snDry = (await notes.action("autonotes_install", inSn)).autonotes;
  assert.deepEqual(snDry.folders, { create: [], existing: [{ name: "Smart Notes", DefNum: 9504, hidden: false }] });
  const snDone = (await notes.action("autonotes_install", { ...inSn, install: true })).autonotes;
  assert.deepEqual(snDone.created, { folders: [], prompts: [], autonotes: ["TDC Test In Folder"] });
  assert.equal(o.autonote.find((r) => r.AutoNoteName === "TDC Test In Folder").Category, 9504);
  assert.equal(o.definition.length, defs, "no folder made");
  assert.equal(sn.ItemName, "Smart Notes");
});

test("plan_change (#142): a planned or today's completed procedure's surfaces/code (fee follows the code) or remove it; billed work never", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const notes = createGatewayClient({ url: s.url, key: TEST_KEYS.notes });
  const o = s.office();
  const code = (c) => o.procedurecode.find((x) => x.ProcCode === c).CodeNum;
  const feeOf = (c, sched = 1) => o.fee.find((f) => f.FeeSched === sched && f.CodeNum === code(c)).Amount;
  const tp = o.procedurelog.find((p) => p.ProcStatus === 1 && p.CodeNum === code("D2392"));
  assert.ok(tp, "the demo has a planned MO-type composite");
  const other = o.procedurelog.find((p) => p.ProcStatus === 2 && p.PatNum !== tp.PatNum);
  const nextNum = () => Math.max(...o.procedurelog.map((p) => p.ProcNum)) + 1;
  const addProc = (x) => { const pl = { ...tp, ProcNum: nextNum(), ...x }; o.procedurelog.push(pl); return pl; };

  // Only Smart Notes' key; the pass-through still can't change procedures for it.
  await assert.rejects(createGatewayClient({ url: s.url, key: TEST_KEYS.daysheet }).action("plan_change", { PatNum: tp.PatNum, ProcNum: tp.ProcNum, surfaces: "MOD" }), (e) => e.status === 403);
  await assert.rejects(notes.request("PUT", `/procedurelogs/${tp.ProcNum}`, { body: { Surf: "MOD" } }), (e) => e.status === 403);

  const refused = (body, status, re) => assert.rejects(notes.action("plan_change", body), (e) => e.status === status && re.test(e.message), JSON.stringify(body));
  await refused({ PatNum: tp.PatNum + 1, ProcNum: tp.ProcNum, surfaces: "MOD" }, 403, /different patient/);
  await refused({ PatNum: tp.PatNum, ProcNum: tp.ProcNum, ToothNum: "3" }, 400, /Only surfaces, procCode or remove/);
  await refused({ PatNum: tp.PatNum, ProcNum: tp.ProcNum, remove: true, surfaces: "MO" }, 400, /not both/);
  await refused({ PatNum: tp.PatNum, ProcNum: tp.ProcNum }, 400, /Send surfaces/);
  const ec = addProc({ ProcStatus: 3, ProcDate: TODAY });
  await refused({ PatNum: ec.PatNum, ProcNum: ec.ProcNum, surfaces: "MOD" }, 403, /is EC: only planned procedures, or ones completed today/);

  // Planned: add a surface, MO D2392 → MOD D2393; the fee follows the code (provider's schedule).
  tp.ProcFee = feeOf("D2392");
  const r = await notes.action("plan_change", { PatNum: tp.PatNum, ProcNum: tp.ProcNum, surfaces: "MOD", procCode: "D2393" });
  assert.deepEqual([r.before.procCode, r.after.procCode, r.after.Surf, r.after.ProcStatus], ["D2392", "D2393", "MOD", "TP"]);
  assert.equal(r.after.ToothNum, r.before.ToothNum, "the tooth stays");
  assert.equal(r.after.ProcFee, feeOf("D2393"));
  assert.deepEqual(r.fee, { feeSched: 1, from: "provider", amount: feeOf("D2393") });
  // The patient's own fee schedule comes first; the newest row when a code is in it twice.
  const pat = o.patient.find((x) => x.PatNum === tp.PatNum);
  pat.FeeSched = 7;
  o.fee.push({ FeeNum: 9001, FeeSched: 7, CodeNum: code("D2392"), Amount: 251, ClinicNum: 0, ProvNum: 0 }, { FeeNum: 9002, FeeSched: 7, CodeNum: code("D2392"), Amount: 262, ClinicNum: 0, ProvNum: 0 });
  const back = await notes.action("plan_change", { PatNum: tp.PatNum, ProcNum: tp.ProcNum, surfaces: "MO", procCode: "D2392" });
  assert.deepEqual(back.fee, { feeSched: 7, from: "patient", amount: 262 });
  assert.equal(back.after.ProcFee, 262);
  delete pat.FeeSched;

  // Completed today, nothing billed: changed through planned and back; same status and date.
  const c = addProc({ ProcStatus: 2, ProcDate: TODAY, CodeNum: code("D2391"), Surf: "O", ProcFee: feeOf("D2391") });
  const cr = await notes.action("plan_change", { PatNum: c.PatNum, ProcNum: c.ProcNum, surfaces: "MO", procCode: "D2392" });
  assert.deepEqual([cr.after.ProcStatus, cr.after.ProcDate, cr.after.procCode, cr.after.Surf, cr.after.ProcFee], ["C", TODAY, "D2392", "MO", feeOf("D2392")]);
  // Not today, on a claim, a payment or an adjustment: refused, nothing changed.
  const old = addProc({ ProcStatus: 2, ProcDate: "2026-01-05", CodeNum: code("D2391"), Surf: "O" });
  await refused({ PatNum: old.PatNum, ProcNum: old.ProcNum, surfaces: "MO" }, 403, /completed on 2026-01-05, not today/);
  o.claimproc.push({ ClaimProcNum: 990001, ClaimNum: 770001, PatNum: c.PatNum, ProcNum: c.ProcNum, Status: 0, InsPayAmt: 0 });
  await refused({ PatNum: c.PatNum, ProcNum: c.ProcNum, surfaces: "MOD" }, 403, /on an insurance claim/);
  await refused({ PatNum: c.PatNum, ProcNum: c.ProcNum, remove: true }, 403, /on an insurance claim/);
  o.claimproc.pop();
  o.paysplit.push({ SplitNum: 990002, PatNum: c.PatNum, ProcNum: c.ProcNum, SplitAmt: 20 });
  await refused({ PatNum: c.PatNum, ProcNum: c.ProcNum, remove: true }, 403, /has a payment on it/);
  o.paysplit.pop();
  o.adjustment.push({ AdjNum: 990003, PatNum: c.PatNum, ProcNum: c.ProcNum, AdjAmt: -10 });
  await refused({ PatNum: c.PatNum, ProcNum: c.ProcNum, surfaces: "O" }, 403, /has an adjustment on it/);
  o.adjustment.pop();
  assert.equal(o.procedurelog.find((p) => p.ProcNum === c.ProcNum).Surf, "MO", "nothing changed");

  // Remove: a completed-today buildup by mistake, and a planned one that wasn't needed.
  const cbu = addProc({ ProcStatus: 2, ProcDate: TODAY, CodeNum: code("D2950"), Surf: "" });
  assert.equal((await notes.action("plan_change", { PatNum: cbu.PatNum, ProcNum: cbu.ProcNum, remove: true })).removed.ProcStatus, "C");
  const bu = addProc({ CodeNum: code("D2950"), Surf: "" });
  assert.equal((await notes.action("plan_change", { PatNum: bu.PatNum, ProcNum: bu.ProcNum, remove: true })).removed.procCode, "D2950");
  assert.ok(!o.procedurelog.some((p) => p.ProcNum === bu.ProcNum || p.ProcNum === cbu.ProcNum));
  assert.ok(o.procedurelog.some((p) => p.ProcNum === other.ProcNum), "other work untouched");
});

test("edit_note (dental-office-suite#285): a completed note gets a new unsigned version, only from the text shown; group notes through their own route; never signs", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const notes = createGatewayClient({ url: s.url, key: TEST_KEYS.notes });
  const o = s.office();
  const latest = (procNum) => o.procnote.filter((n) => n.ProcNum === procNum).sort((a, b) => b.ProcNoteNum - a.ProcNoteNum)[0];
  const done = o.procedurelog.find((p) => p.ProcStatus === 2 && p.ProvNum === 1);
  const plan = o.procedurelog.find((p) => p.ProcStatus === 1);
  const text = "Tooth #30: crown seated, occlusion checked.";
  await notes.request("POST", "/procnotes", { body: { PatNum: done.PatNum, ProcNum: done.ProcNum, Note: text } });

  // Only Smart Notes' key.
  await assert.rejects(createGatewayClient({ url: s.url, key: TEST_KEYS.voice }).action("edit_note", { PatNum: done.PatNum, ProcNum: done.ProcNum, note: "x", shownNote: text }), (e) => e.status === 403);
  const refused = (body, status, re) => assert.rejects(notes.action("edit_note", body), (e) => e.status === status && re.test(e.message), JSON.stringify(body).slice(0, 100));
  const count = () => o.procnote.length;
  const n0 = count();
  await refused({ PatNum: done.PatNum + 1, ProcNum: done.ProcNum, note: "x", shownNote: text }, 403, /different patient/);
  await refused({ PatNum: plan.PatNum, ProcNum: plan.ProcNum, note: "x", shownNote: "" }, 403, /only notes on completed work/);
  await refused({ PatNum: done.PatNum, ProcNum: done.ProcNum, note: "x", shownNote: "older text" }, 409, /changed since it was shown/);
  await refused({ PatNum: done.PatNum, ProcNum: done.ProcNum, note: text, shownNote: text }, 400, /same as the current note/);
  await refused({ PatNum: done.PatNum, ProcNum: done.ProcNum, note: "  ", shownNote: text }, 400, /note must be/);
  await refused({ PatNum: done.PatNum, ProcNum: done.ProcNum, note: "bell \u0007", shownNote: text }, 400, /control character/);
  assert.equal(count(), n0, "nothing written");

  // An unsigned note: a new version, the old one kept.
  const edited = `${text}\nPatient pleased with shade.`;
  const e1 = (await notes.action("edit_note", { PatNum: done.PatNum, ProcNum: done.ProcNum, note: edited, shownNote: text })).edited;
  assert.deepEqual([e1.note, e1.signed, e1.wasSigned], [edited, false, false]);
  assert.equal(latest(done.ProcNum).Note.replace(/\r\n/g, "\n"), edited);
  assert.equal(count(), n0 + 1);
  assert.ok(o.procnote.some((n) => n.ProcNum === done.ProcNum && n.Note === text), "history kept");

  // A signed note: the new version is unsigned and the answer says so; the signed one stays.
  const signed = (await notes.action("sign_note", { PatNum: done.PatNum, ProcNum: done.ProcNum, ProvNum: 1, login: "avery", shownNote: edited })).signed;
  const e2 = (await notes.action("edit_note", { PatNum: done.PatNum, ProcNum: done.ProcNum, note: `${edited}\nAddendum: recall 6 months.`, shownNote: signed.note })).edited;
  assert.deepEqual([e2.signed, e2.wasSigned], [false, true]);
  assert.match(e2.message, /signs it again/);
  assert.ok(!latest(done.ProcNum).Signature, "never signs");
  assert.ok(o.procnote.some((n) => n.ProcNum === done.ProcNum && n.Signature), "the signed version stays in history");

  // A group note, signed: through PUT GroupNote, unsigned after.
  const gtext = "Visit: exam and cleaning, no concerns.";
  const g = Number((await notes.request("POST", "/procedurelogs/GroupNote", { body: { PatNum: done.PatNum, Note: gtext, ProcNums: [done.ProcNum], ProvNum: 1, isSigned: "false" } })).ProcNum);
  const gshown = latest(g).Note.replace(/\r\n/g, "\n");
  const gs = (await notes.action("sign_note", { PatNum: done.PatNum, ProcNum: g, ProvNum: 1, login: "avery", shownNote: gshown })).signed;
  const e3 = (await notes.action("edit_note", { PatNum: done.PatNum, ProcNum: g, note: `${gshown}\nCorrected: no concerns, home care reviewed.`, shownNote: gs.note })).edited;
  assert.deepEqual([e3.signed, e3.wasSigned], [false, true]);
  assert.ok(!latest(g).Signature && latest(g).Note.endsWith("home care reviewed."));
  // With "aggregate" on, a procedure note written after the group note would be put in front: refused.
  await notes.request("POST", "/procnotes", { body: { PatNum: done.PatNum, ProcNum: done.ProcNum, Note: "Later remark on the procedure." } });
  const before = count();
  await refused({ PatNum: done.PatNum, ProcNum: g, note: "Another try.", shownNote: e3.note }, 403, /has a note of its own/);
  assert.equal(count(), before, "nothing written");
});

test("documents_list and document_file (#147): Insurance reads a patient's scanned card from Imaging; read-only, own patient only", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const ins = createGatewayClient({ url: s.url, key: TEST_KEYS.insurance });
  const o = s.office();
  const docs = o.document;
  const pat = docs[0].PatNum;
  const other = docs.find((d) => d.PatNum !== pat);

  // Insurance's key only; the pass-through can't reach /documents.
  await assert.rejects(createGatewayClient({ url: s.url, key: TEST_KEYS.finder }).action("documents_list", { PatNum: pat }), (e) => e.status === 403);
  await assert.rejects(ins.request("GET", "/documents", { params: { PatNum: pat } }), (e) => e.status === 403);

  const all = await ins.action("documents_list", { PatNum: pat });
  assert.equal(all.documents.length, 4);
  assert.equal(all.filesReadable, true);
  const list = await ins.action("documents_list", { PatNum: pat, folder: "insurance" });
  assert.deepEqual(list.documents.map((d) => d.Description), ["Eligibility primary", "Insurance card front", "Old card (file missing)"], "newest first, one folder");
  const card = list.documents[1];
  assert.deepEqual([card.folder, card.type], ["Insurance", "png"]);
  assert.deepEqual([card.DateCreated, card.DateTStamp], ["2026-11-02 09:14:00", "2026-11-05 16:40:00"], "both dates (#147)");
  assert.ok(card.size > 1000);
  assert.equal(list.documents[2].size, null, "a missing file has no size");

  const f = (await ins.action("document_file", { PatNum: pat, DocNum: card.DocNum })).document;
  assert.deepEqual([f.mime, f.type, f.folder], ["image/png", "png", "Insurance"]);
  assert.deepEqual([f.DateCreated, f.DateTStamp], ["2026-11-02 09:14:00", "2026-11-05 16:40:00"]);
  const bytes = Buffer.from(f.base64, "base64");
  assert.equal(bytes.length, f.size);
  assert.equal(bytes.subarray(1, 4).toString(), "PNG");
  const pdf = (await ins.action("document_file", { PatNum: pat, DocNum: list.documents[0].DocNum })).document;
  assert.equal(pdf.mime, "application/pdf");
  assert.equal(Buffer.from(pdf.base64, "base64").subarray(0, 5).toString(), "%PDF-");

  // Another patient's document, a missing file, bad numbers: refused.
  await assert.rejects(ins.action("document_file", { PatNum: pat, DocNum: other.DocNum }), (e) => e.status === 403 && /different patient/.test(e.message));
  await assert.rejects(ins.action("document_file", { PatNum: pat, DocNum: list.documents[2].DocNum }), (e) => e.status === 404 && /isn't in the images folder/.test(e.message));
  await assert.rejects(ins.action("document_file", { PatNum: pat, DocNum: "1 OR 1" }), (e) => e.status === 400);
  // A file name that tries to leave the patient's folder is never opened.
  docs.push({ DocNum: 999, PatNum: pat, DocCategory: 9801, FileName: "..\\..\\secret.png", Description: "x", DateCreated: "2026-11-03 00:00:00" });
  await assert.rejects(ins.action("document_file", { PatNum: pat, DocNum: 999 }), (e) => e.status === 403 && /isn't one the gateway will open/.test(e.message));
  docs.pop();
});

test("od_append_procedure_note on a group note: through PUT GroupNote (Open Dental refuses POST /procnotes there), unsigned, aggregate check", async (t) => {
  const { startDemoStack } = require("../opendental-demo/stack");
  const { DEMO_KEYS } = require("../gateway/detect");
  const { createClient } = require("../core/odclient");
  const { buildClinicalTools } = require("../core/clinical-tools");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const od = createClient({ baseUrl: s.odUrl, ...DEMO_KEYS });
  const tools = Object.fromEntries(buildClinicalTools(od, { allowChartChanges: true }).map((x) => [x.name, x]));
  const o = s.office();
  const latest = (n) => o.procnote.filter((x) => x.ProcNum === n).sort((a, b) => b.ProcNoteNum - a.ProcNoteNum)[0];
  const done = o.procedurelog.find((p) => p.ProcStatus === 2);
  const g = Number((await od.request("POST", "/procedurelogs/GroupNote", { body: { PatNum: done.PatNum, Note: "Visit note.", ProcNums: [done.ProcNum], isSigned: "false" } })).ProcNum);
  const base = latest(g).Note;

  await tools.od_append_procedure_note.run({ pat_num: done.PatNum, proc_num: g, note: "Addendum: patient called, no sensitivity." });
  assert.equal(latest(g).Note, `${base}\r\nAddendum: patient called, no sensitivity.`);
  assert.ok(!latest(g).Signature, "saved unsigned");

  // A note written on the procedure afterwards would be put in front of the group note: refused.
  await tools.od_append_procedure_note.run({ pat_num: done.PatNum, proc_num: done.ProcNum, note: "Later remark." });
  const n = o.procnote.length;
  await assert.rejects(tools.od_append_procedure_note.run({ pat_num: done.PatNum, proc_num: g, note: "Another addendum." }), /has a note of its own/);
  assert.equal(o.procnote.length, n, "nothing written");
});

test("surfaces (#151, #165): front teeth F/I, back teeth B/O, 5 as V; arch, quadrant and sextant codes take U/L, UR/UL/LR/LL, 1-6", async (t) => {
  const { startDemoStack } = require("../opendental-demo/stack");
  const { DEMO_KEYS } = require("../gateway/detect");
  const { createClient } = require("../core/odclient");
  const { buildClinicalTools } = require("../core/clinical-tools");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const od = createClient({ baseUrl: s.odUrl, ...DEMO_KEYS });
  const tools = Object.fromEntries(buildClinicalTools(od, { allowChartChanges: true }).map((x) => [x.name, x]));
  const o = s.office();
  const pat = o.patient[0].PatNum;
  const plan = async (a) => (await tools.od_plan_procedure.run({ pat_num: pat, ...a })).results;
  const surfOf = (r) => (r.procedure || r).Surf;

  // #165: Open Dental checks surfaces per tooth (the demo too): front teeth F/I, back teeth B/O.
  await assert.rejects(od.request("POST", "/procedurelogs", { body: { PatNum: pat, ProcStatus: "TP", procCode: "D2330", ToothNum: "8", Surf: "B" } }), /B\/F, V, M, O\/I, D, L/);
  await assert.rejects(od.request("POST", "/procedurelogs", { body: { PatNum: pat, ProcStatus: "TP", procCode: "D2392", ToothNum: "3", Surf: "F" } }), /B\/F, V, M, O\/I, D, L/);
  assert.equal(surfOf(await plan({ proc_code: "D2330", tooth: "8", surfaces: "F" })), "F");
  assert.equal(surfOf(await plan({ proc_code: "D2330", tooth: "8", surfaces: "B" })), "F");
  assert.equal(surfOf(await plan({ proc_code: "D2392", tooth: "8", surfaces: "MO" })), "MI");
  assert.equal(surfOf(await plan({ proc_code: "D2330", tooth: "8", surfaces: "5" })), "V");
  assert.equal(surfOf(await plan({ proc_code: "D2330", tooth: "E", surfaces: "B" })), "F");
  assert.equal(surfOf(await plan({ proc_code: "D2392", tooth: "3", surfaces: "MI" })), "MO");
  assert.equal(surfOf(await plan({ proc_code: "D2392", tooth: "28", surfaces: "F" })), "B");
  assert.equal(surfOf(await plan({ proc_code: "D2392", tooth: "3", surfaces: "5" })), "V");
  // Changing a planned front tooth's surfaces uses its own tooth.
  const front = await plan({ proc_code: "D2392", tooth: "9", surfaces: "M" });
  const changed = (await tools.od_update_planned_procedure.run({ pat_num: pat, proc_num: (front.procedure || front).ProcNum, surfaces: "MO" })).results;
  assert.equal((changed.procedure || changed).Surf, "MI");

  // Arch, quadrant, sextant.
  assert.equal(surfOf(await plan({ proc_code: "D5225", surfaces: "max" })), "U");
  assert.equal(surfOf(await plan({ proc_code: "D5110", surfaces: "Lower" })), "L");
  assert.equal(surfOf(await plan({ proc_code: "D4341", surfaces: "upper right" })), "UR");
  assert.equal(surfOf(await plan({ proc_code: "D4341", surfaces: "ll" })), "LL");
  assert.equal(surfOf(await plan({ proc_code: "N9001", surfaces: "3" })), "3");
  const n = o.procedurelog.length;
  await assert.rejects(plan({ proc_code: "D5225" }), /charted by arch: give surfaces as U \(upper\) or L \(lower\)/);
  await assert.rejects(plan({ proc_code: "D5225", surfaces: "UR" }), /isn't an arch for D5225: use U \(upper\) or L \(lower\)/);
  await assert.rejects(plan({ proc_code: "D4341", surfaces: "U" }), /quadrant for D4341: use UR, UL, LR or LL/);
  await assert.rejects(plan({ proc_code: "N9001", surfaces: "7" }), /use 1 to 6/);
  assert.equal(o.procedurelog.length, n, "nothing written when refused");

  // Changing a planned one keeps the same rules (the code's own area).
  const sr = o.procedurelog.find((p) => p.Surf === "UR");
  const up = (await tools.od_update_planned_procedure.run({ pat_num: pat, proc_num: sr.ProcNum, surfaces: "lower left" })).results;
  assert.equal(surfOf(up), "LL");
});

test("od_remove_duplicate_fees: dry run first; deletes only older copies of codes listed twice, keeps the newest; read back", async (t) => {
  const { startDemoStack } = require("../opendental-demo/stack");
  const { DEMO_KEYS } = require("../gateway/detect");
  const { createClient } = require("../core/odclient");
  const { buildClinicalTools } = require("../core/clinical-tools");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const od = createClient({ baseUrl: s.odUrl, ...DEMO_KEYS });
  const o = s.office();
  const code = (c) => o.procedurecode.find((x) => x.ProcCode === c).CodeNum;
  // Schedule 1 lists D2391 and D2392 twice (an imported update), D2140 once; another schedule untouched.
  o.fee.push(
    { FeeNum: 9101, FeeSched: 1, CodeNum: code("D2391"), Amount: 262, ClinicNum: 0, ProvNum: 0 },
    { FeeNum: 9102, FeeSched: 1, CodeNum: code("D2392"), Amount: 333, ClinicNum: 0, ProvNum: 0 },
    { FeeNum: 9103, FeeSched: 1, CodeNum: code("D2391"), Amount: 300, ClinicNum: 0, ProvNum: 5 },
    { FeeNum: 9201, FeeSched: 4, CodeNum: code("D2391"), Amount: 1, ClinicNum: 0, ProvNum: 0 },
    { FeeNum: 9202, FeeSched: 4, CodeNum: code("D2391"), Amount: 2, ClinicNum: 0, ProvNum: 0 },
  );
  const before = o.fee.length;
  const off = Object.fromEntries(buildClinicalTools(od, { allowChartChanges: false }).map((x) => [x.name, x]));
  await assert.rejects(off.od_remove_duplicate_fees.run({ fee_sched: 1 }), /Chart changes are turned off/);
  const tools = Object.fromEntries(buildClinicalTools(od, { allowChartChanges: true }).map((x) => [x.name, x]));

  const dry = await tools.od_remove_duplicate_fees.run({ fee_sched: 1 });
  assert.equal(dry.dry_run, true);
  assert.deepEqual([dry.codes_listed_twice_or_more, dry.older_copies], [2, 2]);
  assert.equal(o.fee.length, before, "a dry run deletes nothing");

  await assert.rejects(tools.od_remove_duplicate_fees.run({ fee_sched: 1, confirm: true, max_deletes: 1 }), /more than max_deletes/);
  const done = (await tools.od_remove_duplicate_fees.run({ fee_sched: 1, confirm: true })).results;
  assert.equal(done.deleted, 2);
  const s1 = o.fee.filter((f) => f.FeeSched === 1);
  assert.deepEqual(s1.filter((f) => f.CodeNum === code("D2391") && f.ProvNum === 0).map((f) => f.Amount), [262], "the newest stays");
  assert.deepEqual(s1.filter((f) => f.CodeNum === code("D2392")).map((f) => f.Amount), [333]);
  assert.ok(s1.some((f) => f.FeeNum === 9103), "a provider's own fee is not a duplicate of the general one");
  assert.ok(s1.some((f) => f.CodeNum === code("D2140")), "a code listed once stays");
  assert.equal(o.fee.filter((f) => f.FeeSched === 4).length, 2, "other schedules untouched");
  const again = await tools.od_remove_duplicate_fees.run({ fee_sched: 1 });
  assert.equal(again.older_copies, 0);
});

test("frequency_history (#157), implants_to_restore (#153), Dx (#155), CoverageChanged (#157)", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const o = s.office();
  const code = (c) => (o.procedurecode.find((x) => x.ProcCode === c) || o.procedurecode[o.procedurecode.push({ CodeNum: 9000 + o.procedurecode.length, ProcCode: c, Descript: c, AbbrDesc: c, ProcCat: 0, TreatArea: "Tooth", Fee: 1000 }) - 1]).CodeNum;
  const pat = o.patient.find((p) => p.PatStatus === 0).PatNum;
  let n = Math.max(...o.procedurelog.map((p) => p.ProcNum));
  const add = (x) => o.procedurelog.push({ ProcNum: ++n, PatNum: pat, ProvNum: 1, AptNum: 0, Priority: 0, ToothNum: "", Surf: "", ProcFee: 100, UnitQty: 1, BaseUnits: 0, DateTP: x.ProcDate, ...x });
  add({ CodeNum: code("D4341"), ProcStatus: 2, ProcDate: "2026-05-01", Surf: "UR" });
  add({ CodeNum: code("D4341"), ProcStatus: 2, ProcDate: "2026-05-08", Surf: "LL" });
  add({ CodeNum: code("D1110"), ProcStatus: 2, ProcDate: "2026-06-01" });
  // Implants: #19 placed, crown planned; #30 placed and restored; #3 placed last month (healing).
  add({ CodeNum: code("D6010"), ProcStatus: 2, ProcDate: "2026-03-02", ToothNum: "19" });
  add({ CodeNum: code("D6065"), ProcStatus: 1, ProcDate: "2026-11-01", ToothNum: "19", ProcFee: 1800 });
  add({ CodeNum: code("D6010"), ProcStatus: 2, ProcDate: "2026-02-02", ToothNum: "30" });
  add({ CodeNum: code("D6065"), ProcStatus: 2, ProcDate: "2026-07-02", ToothNum: "30" });
  add({ CodeNum: code("D6010"), ProcStatus: 2, ProcDate: new Date(Date.parse(TODAY) - 20 * 864e5).toISOString().slice(0, 10), ToothNum: "3" });

  const ins = createGatewayClient({ url: s.url, key: TEST_KEYS.insurance });
  const { rows: fh } = await ins.runReport("frequency_history", { patients: [pat], categories: ["SRP", "PROPHY"] });
  const srp = fh.find((r) => r.Category === "SRP");
  assert.equal(srp.ByQuadrant.UR, "2026-05-01");
  assert.equal(srp.ByQuadrant.LL, "2026-05-08");
  assert.equal(srp.LastDate, "2026-05-08");
  assert.deepEqual(srp.Dates.slice(0, 2), ["2026-05-08", "2026-05-01"], "newest first");
  assert.ok(fh.find((r) => r.Category === "PROPHY").Dates.includes("2026-06-01"));
  assert.deepEqual(fh.map((r) => r.Category).sort(), ["PROPHY", "SRP"]);
  await assert.rejects(ins.runReport("frequency_history", { patients: [pat], categories: ["ORTHO"] }), (e) => e.status === 400);
  const { rows: xr } = await ins.runReport("xray_history", { patients: [pat] });
  assert.deepEqual(xr.map((r) => r.Category), ["BWX", "FMX", "PANO"], "xray_history unchanged");

  const finder = createGatewayClient({ url: s.url, key: TEST_KEYS.finder });
  const { rows: imp } = await finder.runReport("implants_to_restore", { patients: [pat] });
  const t19 = imp.find((r) => r.ToothNum === "19");
  assert.deepEqual([t19.RestorationPlanned, t19.PlannedFee, t19.PlacedDate], [1, 1800, "2026-03-02"]);
  assert.ok(!imp.some((r) => r.ToothNum === "30"), "restored after placement");
  assert.ok(!imp.some((r) => r.ToothNum === "3"), "still healing (placed less than 3 months ago)");
  const { rows: uns } = await finder.runReport("unscheduled_treatment", { patients: [pat], include_hygiene: "true" });
  assert.ok(uns.every((r) => typeof r.Dx === "string"));

  const { rows: rem } = await ins.runReport("insurance_remaining", {});
  assert.ok(rem.length && rem.every((r) => "CoverageChanged" in r));
});

test("claims follow-up (#158): the reports answer; the insurance key changes a claim note and puts a sent claim back to Unsent, nothing more", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const ins = createGatewayClient({ url: s.url, key: TEST_KEYS.insurance });
  const P = require("../gateway/presets").PRESETS.insurance.reports;
  for (const r of ["claims_followup", "claim_detail", "preauths"]) assert.ok(P.includes(r), r);
  const fu = (await ins.runReport("claims_followup", {})).rows;
  assert.ok(fu.length >= 1);
  assert.ok(fu.every((r) => ["unpaid", "zero", "short"].includes(r.Kind)));
  const sent = fu.find((r) => r.Kind === "unpaid");
  assert.ok(sent, "the demo has a sent claim with no answer");
  const det = (await ins.runReport("claim_detail", { claim: sent.ClaimNum, patient: sent.PatNum })).rows;
  assert.ok(det.length >= 1 && det.every((r) => r.ClaimNum === sent.ClaimNum && "GroupNote" in r && "LastBWX" in r));
  assert.deepEqual((await ins.runReport("claim_detail", { claim: sent.ClaimNum, patient: sent.PatNum + 1 })).rows, []);
  assert.ok(Array.isArray((await ins.runReport("preauths", {})).rows));

  // Note: only when it still says what was read.
  const body = { PatNum: sent.PatNum, ClaimNum: sent.ClaimNum };
  const long = "Narrative: tooth fractured below the gumline; crown needed to restore function. X-ray and photo attached.";
  const n1 = (await ins.action("claim_set_note", { ...body, note: long, expect: "" })).claim;
  assert.equal(n1.ClaimNote, long);
  assert.match(n1.warning, /80 characters/);
  await assert.rejects(ins.action("claim_set_note", { ...body, note: "Other", expect: "" }), (e) => e.status === 409 && /changed since/.test(e.message));
  await assert.rejects(ins.action("claim_set_note", { ...body, PatNum: sent.PatNum + 1, note: "x", expect: long }), (e) => e.status === 403);
  assert.equal((await ins.action("claim_set_note", { ...body, note: "Short note", expect: long })).claim.warning, undefined);

  // Resend: a sent claim goes back to Unsent; then it's no longer Sent, so a second try is refused.
  assert.equal((await ins.action("claim_mark_resend", body)).claim.ClaimStatus, "U");
  await assert.rejects(ins.action("claim_mark_resend", body), (e) => e.status === 403 && /not Sent/.test(e.message));
  assert.ok(!(await ins.runReport("claims_followup", {})).rows.some((r) => r.ClaimNum === sent.ClaimNum && r.Kind === "unpaid"));
  // A received claim is refused, pointing to Open Dental's corrected claim.
  const recv = (await ins.runReport("claims_followup", {})).rows.find((r) => r.Kind !== "unpaid");
  if (recv) await assert.rejects(ins.action("claim_mark_resend", { PatNum: recv.PatNum, ClaimNum: recv.ClaimNum }), (e) => e.status === 403 && /Corrected/.test(e.message));
  // Other keys can't.
  const notes = createGatewayClient({ url: s.url, key: TEST_KEYS.notes });
  await assert.rejects(notes.action("claim_mark_resend", body), (e) => e.status === 403);
});

test("Treatment Planner (#162, #163): reads fees for the draft, and dx_by_code counts the office's diagnoses per code", async (t) => {
  const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const o = s.office();
  o.definition.push({ DefNum: 1601, Category: 16, ItemName: "Caries", ItemOrder: 0 }, { DefNum: 1602, Category: 16, ItemName: "Fractured tooth", ItemOrder: 1 });
  const crown = o.procedurecode.find((c) => c.ProcCode === "D2740") || o.procedurecode[0];
  const pat = o.patient.find((p) => p.PatStatus === 0).PatNum;
  let n = Math.max(...o.procedurelog.map((p) => p.ProcNum));
  const add = (x) => o.procedurelog.push({ ProcNum: ++n, PatNum: pat, ProvNum: 1, AptNum: 0, Priority: 0, ToothNum: "3", Surf: "", ProcFee: 100, UnitQty: 1, BaseUnits: 0, CodeNum: crown.CodeNum, ...x });
  for (let i = 0; i < 4; i++) add({ ProcStatus: 2, ProcDate: "2026-06-0" + (i + 1), DateTP: "2026-05-01", Dx: 1602 });
  for (let i = 0; i < 3; i++) add({ ProcStatus: 1, ProcDate: "2026-11-01", DateTP: "2026-11-01", Dx: 1601 });
  add({ ProcStatus: 2, ProcDate: "2020-01-01", DateTP: "2020-01-01", Dx: 1601 }); // too old
  add({ ProcStatus: 6, ProcDate: "2026-06-01", DateTP: "2026-06-01", Dx: 1602 }); // deleted: not counted
  const voice = createGatewayClient({ url: s.url, key: TEST_KEYS.voice });
  const rows = (await voice.runReport("dx_by_code", {})).rows.filter((r) => r.ProcCode === crown.ProcCode);
  assert.deepEqual(rows, [
    { ProcCode: crown.ProcCode, DxDefNum: 1602, DxName: "Fractured tooth", Count: 4 },
    { ProcCode: crown.ProcCode, DxDefNum: 1601, DxName: "Caries", Count: 3 },
  ]);
  assert.equal((await voice.runReport("dx_by_code", { min: 4 })).rows.filter((r) => r.ProcCode === crown.ProcCode).length, 1);
  assert.ok(!Object.keys(rows[0]).some((k) => /Pat|Date|Name$/.test(k) && k !== "DxName"));
  // #162: the fee lookups are readable with the voice key, read-only.
  for (const p of ["/fees", "/patplans"]) assert.ok(Array.isArray(await voice.request("GET", p, { query: p === "/patplans" ? { PatNum: pat } : { FeeSched: 1 } })), p);
  assert.ok(await voice.request("GET", "/providers/1"));
  await assert.rejects(voice.request("DELETE", "/fees/1"), (e) => e.status === 403);
  await assert.rejects(voice.request("PUT", "/fees/1", { body: { Amount: 1 } }), (e) => e.status === 403);
});
