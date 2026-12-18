"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFakeOD } = require("./fake-od");
const { createClient, normalizeBaseUrl, guardReadOnlySql, redact, recordId, checkDate, ODError } = require("../core/odclient");
const { buildReport, describeReports, REPORTS, runReport, parseLabel } = require("../core/reports");

const KEYS = { developerKey: "devKey123", customerKey: "custKey456" };

test("base URL: cloud default, LAN http ok, public http refused, junk refused", () => {
  assert.equal(normalizeBaseUrl(""), "https://api.opendental.com/api/v1");
  assert.equal(normalizeBaseUrl("http://192.168.1.20:30223/api/v1/"), "http://192.168.1.20:30223/api/v1");
  assert.equal(normalizeBaseUrl("http://odserver:30223/api/v1"), "http://odserver:30223/api/v1");
  assert.throws(() => normalizeBaseUrl("http://example.com/api/v1"), /Plain http/);
  assert.throws(() => normalizeBaseUrl("https://user:pw@example.com"), /username/);
  assert.throws(() => normalizeBaseUrl("ftp://x"), ODError);
  assert.throws(() => normalizeBaseUrl("not a url"), /not a valid URL/);
});

test("SQL guard allows reads, blocks writes even when hidden", () => {
  assert.ok(guardReadOnlySql("SELECT 'delete me' AS x FROM patient WHERE a<'2026'").includes("< '2026'"));
  assert.ok(guardReadOnlySql("SET @d = '2026-01-01'; SELECT @d"));
  for (const bad of [
    "DELETE FROM patient",
    "SELECT 1; UPDATE patient SET LName='x'",
    "SELECT * FROM patient INTO OUTFILE '/tmp/x'",
    "SELECT 1 /* */; DROP TABLE patient",
    "CREATE TABLE x (a int)",
    "SELECT SLEEP(10)",
    "WITH a AS (SELECT 1) DELETE FROM patient",
    "SET GLOBAL max_connections = 1",
  ]) {
    assert.throws(() => guardReadOnlySql(bad), /read-only/, bad);
  }
  assert.ok(guardReadOnlySql("CREATE TEMPORARY TABLE t AS SELECT 1; SELECT * FROM t; DROP TEMPORARY TABLE t"));
});

test("redaction removes SSN at every depth", () => {
  const r = redact([{ SSN: "1", a: { PatientSSN: "2", b: [{ ssn: "3", keep: 4 }] } }]);
  assert.deepEqual(r, [{ SSN: "[redacted]", a: { PatientSSN: "[redacted]", b: [{ ssn: "[redacted]", keep: 4 }] } }]);
});

test("validators", () => {
  assert.equal(recordId("x", "42"), 42);
  for (const bad of [0, -1, 1.5, "1e3", "abc", true, "12/3"]) assert.throws(() => recordId("x", bad), ODError, String(bad));
  assert.throws(() => checkDate("d", "2026-02-30"), /real date/);
  assert.doesNotThrow(() => checkDate("d", "2028-02-29"));
});

test("client: auth header, paging, row cap, no key leaks", async () => {
  const od = await startFakeOD();
  try {
    const c = createClient({ baseUrl: od.url, ...KEYS, maxRows: 150 });
    const { rows, truncated } = await c.getAll("/patients", { LName: "smi" });
    assert.equal(rows.length, 150);
    assert.equal(truncated, true);
    assert.equal(od.requests[0].auth, "ODFHIR devKey123/custKey456");
    assert.deepEqual(od.requests.map((r) => r.query.Offset), [undefined, "100"]);

    const all = await createClient({ baseUrl: od.url, ...KEYS }).getAll("/patients", {});
    assert.equal(all.rows.length, 207);
    assert.equal(all.truncated, false);

    await assert.rejects(c.request("GET", "/boom"), (e) => {
      assert.match(e.message, /500/);
      assert.doesNotMatch(e.message, /devKey123|custKey456/);
      return true;
    });
  } finally {
    await od.close();
  }
});

test("client: never follows redirects", async () => {
  const od = await startFakeOD();
  try {
    const c = createClient({ baseUrl: od.url, ...KEYS });
    await assert.rejects(c.request("GET", "/redirect"), /redirect/);
    assert.equal(od.requests.length, 1);
  } finally {
    await od.close();
  }
});

test("client: retries 429 with Retry-After, bounded", async () => {
  const od = await startFakeOD();
  try {
    const c = createClient({ baseUrl: od.url, ...KEYS, maxRetries: 2 });
    od.state.failNext.push({ status: 429, retryAfter: "0" }, { status: 503, retryAfter: "0" });
    const r = await c.request("GET", "/providers");
    assert.equal(r[0].ProvNum, 1);
    assert.equal(od.requests.length, 3);

    od.state.failNext.push({ status: 429, retryAfter: "0" }, { status: 429, retryAfter: "0" }, { status: 429, retryAfter: "0" });
    await assert.rejects(c.request("GET", "/providers"), /429/);

    od.state.failNext.push({ status: 429, retryAfter: "3600" });
    await assert.rejects(c.request("GET", "/providers"), /429/);
  } finally {
    await od.close();
  }
});

test("client: rejects bad paths and missing keys before any request", async () => {
  const od = await startFakeOD();
  try {
    const c = createClient({ baseUrl: od.url, ...KEYS });
    for (const p of ["/patients/../x", "patients", "/a?b=1", "/a#x"]) await assert.rejects(c.request("GET", p), /Invalid API path/);
    await assert.rejects(createClient({ baseUrl: od.url }).request("GET", "/providers"), /Developer Key is not set/);
    assert.equal(od.requests.length, 0);
  } finally {
    await od.close();
  }
});

test("client: paces cloud-style requests", async () => {
  const od = await startFakeOD();
  try {
    const c = createClient({ baseUrl: od.url, ...KEYS, minIntervalMs: 150 });
    const t = Date.now();
    await Promise.all([c.request("GET", "/providers"), c.request("GET", "/providers"), c.request("GET", "/providers")]);
    assert.ok(Date.now() - t >= 290, "three requests should take at least two intervals");
  } finally {
    await od.close();
  }
});

test("reports: every report builds valid read-only SQL", () => {
  const sample = { claim: 7, from: "2026-01-01", to: "2026-01-31", codes: ["D2740", "D2950"], patient: 5, since: "2026-11-15", date: "2026-11-16", patplans: [1, 2], plans: [1, 2], patients: [5, 6] };
  for (const [name, def] of Object.entries(REPORTS)) {
    const params = {};
    for (const [k, s] of Object.entries(def.params)) if (s.required) params[k] = sample[k];
    if (def.check) def.params.patients ? (params.patients = [1, 2]) : def.params.plans ? (params.plans = [1, 2]) : null;
    const sql = buildReport(name, params);
    assert.doesNotThrow(() => guardReadOnlySql(sql), name);
    // Every report carries its label (issue #42) right after SELECT, with its checked parameters.
    assert.match(sql, new RegExp(`^SELECT /\\* tdc-report:${name} v1 \\{`), name);
    const label = parseLabel(sql);
    assert.equal(label.name, name);
    for (const [k, v] of Object.entries(params)) assert.deepEqual(label.params[k], v, `${name}.${k}`);
  }
  assert.equal(describeReports().length, Object.keys(REPORTS).length);
});

test("reports: the longest date range a report takes stays under the 20,000-character query limit (#99)", () => {
  for (const [name, def] of Object.entries(REPORTS)) {
    if (!def.params.from || !def.params.to) continue;
    const params = {};
    for (const [k, s] of Object.entries(def.params)) if (s.required) params[k] = { from: "2024-01-01", to: "2026-12-31", since: "2024-01-01", date: "2026-11-16", patient: 5, claim: 7, codes: ["D2740", "D2950"] }[k];
    if (def.check) continue;
    const sql = buildReport(name, params);
    assert.ok(sql.length < 20000, `${name}: ${sql.length} characters for 3 years`);
    assert.doesNotThrow(() => guardReadOnlySql(sql), name);
  }
});

test("reports: the label reaches Open Dental through runReport, and can't close its comment", async () => {
  let sent;
  const od = { shortQuery: async (sql) => ((sent = sql), { rows: [{ NewPatients: 3 }] }) };
  await runReport(od, "new_patients", { from: "2026-11-01", to: "2026-11-30" });
  assert.deepEqual(parseLabel(sent), { name: "new_patients", version: 1, params: { from: "2026-11-01", to: "2026-11-30" } });
  const { labelSql } = require("../core/reports");
  const s = labelSql("x", { a: "*/ DROP TABLE patient" }, "SELECT 1");
  assert.equal((s.match(/\*\//g) || []).length, 1);
  assert.equal(parseLabel(s).params.a, "*/ DROP TABLE patient");
  assert.equal(parseLabel("SELECT 1"), null);
});

test("reports: parameters are validated, never pasted raw", () => {
  assert.throws(() => buildReport("production_by_provider", { from: "2026-01-01" }), /needs "to"/);
  assert.throws(() => buildReport("production_by_provider", { from: "2026-01-01' OR 1=1 --", to: "2026-01-31" }), /date/);
  assert.throws(() => buildReport("procedure_counts", { from: "2026-01-01", to: "2026-01-31", codes: ["D2740'); DROP"] }), /procedure code/);
  assert.throws(() => buildReport("patient_recall", { patient: "1 OR 1=1" }), /positive whole number/);
  assert.throws(() => buildReport("production_by_provider", { from: "2026-02-01", to: "2026-01-01" }), /after/);
  assert.throws(() => buildReport("production_by_provider", { from: "2026-01-01", to: "2026-01-31", extra: 1 }), /no parameter "extra"/);
  assert.throws(() => buildReport("__proto__", {}), /Unknown report/);
  assert.throws(() => buildReport("writeoffs_by_provider", { from: "2026-01-01", to: "2026-01-31", basis: "x" }), /one of/);
  assert.match(buildReport("writeoffs_by_provider", { from: "2026-01-01", to: "2026-01-31", basis: "payment" }), /cp\.DateCP BETWEEN/);
  assert.match(buildReport("procedure_counts", { from: "2026-01-01", to: "2026-01-31", codes: "D2740, D6058" }), /IN \('D2740','D6058'\)/);
});

test("pacing follows the Open Dental plan for the cloud, none for local", () => {
  const cloud = (o) => createClient({ ...KEYS, ...o }).minIntervalMs;
  assert.equal(cloud({}), 1000);
  assert.equal(cloud({ plan: "read-all" }), 5000);
  assert.equal(cloud({ plan: "Enterprise" }), 500);
  assert.equal(cloud({ plan: "standard", minIntervalMs: 1500 }), 1500);
  assert.equal(cloud({ minIntervalMs: "" }), 1000);
  assert.equal(createClient({ ...KEYS, baseUrl: "http://192.168.1.5:30223/api/v1", plan: "read-all" }).minIntervalMs, 0);
  assert.throws(() => cloud({ plan: "gold" }), /Unknown Open Dental API plan/);
  assert.throws(() => cloud({ minIntervalMs: -1 }), /between 0 and 60000/);
});

test("reports: every declared column is selected by the SQL (or made by its post step)", () => {
  const sample = { claim: 7, from: "2026-01-01", to: "2026-01-31", codes: ["D2740"], patient: 5, since: "2026-11-15", date: "2026-11-16", patplans: [1, 2], plans: [1, 2], patients: [5, 6] };
  for (const [name, def] of Object.entries(REPORTS)) {
    if (!def.columns || def.columnsFor) continue;
    const params = {};
    for (const [k, s] of Object.entries(def.params)) if (s.required) params[k] = sample[k];
    if (def.check) def.params.patients ? (params.patients = [1, 2]) : def.params.date ? (params.date = "2026-11-16") : def.params.plans ? (params.plans = [1]) : null;
    const sql = buildReport(name, params);
    const madeByPost = { insurance_remaining: ["Remaining", "IsEstimate"], insurance_coverage: ["Remaining", "IsEstimate"] }[name] || [];
    if (def.post && !Object.keys(madeByPost).length && name !== "insurance_remaining") continue; // post steps may build columns; checked by their own tests
    for (const c of def.columns) if (!madeByPost.includes(c)) assert.match(sql, new RegExp(`\\b${c}\\b`), `${name}.${c}`);
  }
  // The outer SELECT of insurance_remaining passes LastVerified through (#60).
  assert.match(buildReport("insurance_remaining", {}), /t\.LastVerified, t\.CoverageChanged, t\.AsOf/);
});

test("odclient: up to 4 requests at once on a local Open Dental; one at a time when spaced (issue #66)", async () => {
  const { createClient } = require("../core/odclient");
  let now = 0;
  let peak = 0;
  const fetch = async () => {
    now++;
    peak = Math.max(peak, now);
    await new Promise((r) => setTimeout(r, 20));
    now--;
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  };
  const local = createClient({ baseUrl: "http://192.168.50.2:30223/api/v1", developerKey: "dev1", customerKey: "cust1", fetch });
  assert.equal(local.concurrency, 4);
  await Promise.all(Array.from({ length: 10 }, () => local.request("GET", "/providers")));
  assert.equal(peak, 4);
  peak = 0;
  const spaced = createClient({ baseUrl: "http://192.168.50.2:30223/api/v1", developerKey: "dev1", customerKey: "cust1", fetch, minIntervalMs: 5, concurrency: 4 });
  assert.equal(spaced.concurrency, 1);
  await Promise.all(Array.from({ length: 4 }, () => spaced.request("GET", "/providers")));
  assert.equal(peak, 1);
  // A failing request frees its place.
  let n = 0;
  const flaky = createClient({ baseUrl: "http://192.168.50.2:30223/api/v1", developerKey: "dev1", customerKey: "cust1", concurrency: 1, maxRetries: 0, fetch: async () => (++n === 1 ? new Response("{}", { status: 400 }) : new Response("[]", { status: 200 })) });
  await assert.rejects(flaky.request("GET", "/providers"));
  assert.deepEqual(await flaky.request("GET", "/providers"), []);
  assert.throws(() => createClient({ baseUrl: "http://192.168.50.2:30223/api/v1", developerKey: "dev1", customerKey: "cust1", concurrency: 20 }), /1 to 8/);
});

test("listAll reads every page, and refuses a capped list (#71)", async () => {
  const { listAll } = require("../core/odclient");
  const pages = [Array.from({ length: 100 }, (_, i) => ({ N: i })), [{ N: 100 }]];
  const direct = { request: async (m, p, { params }) => pages[(Number(params.Offset) || 0) / 100] || [] };
  const { createClient } = require("../core/odclient");
  assert.equal((await listAll(direct, "/commlogs", { PatNum: 1 })).length, 100, "no getAll: one plain GET (fallback for bare fakes)");
  const full = { getAll: async () => ({ rows: [...pages[0], ...pages[1]], truncated: false }) };
  assert.equal((await listAll(full, "/commlogs", { PatNum: 1, ProcNum: undefined })).length, 101);
  const capped = { getAll: async () => ({ rows: pages[0], truncated: true }) };
  await assert.rejects(listAll(capped, "/carriers"), (e) => e.code === "too_many" && /Nothing was changed/.test(e.message));
  assert.ok(createClient);
});
