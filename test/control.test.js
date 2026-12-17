"use strict";
// The gateway's side of "every key is entered in the Dashboard" (TDC-Office-Plan issue #70).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createControl, parseEnv, updateEnvFile } = require("../gateway/control");
const { ODError } = require("../core/odclient");

function setup(t, { answer = async () => [{ ProvNum: 1 }], envText = "OD_BASE_URL=http://192.0.2.1:30223/api/v1\nLAB_SYNC_SECRET=keepme\n", isDemo = () => false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "odg-control-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, "config");
  const modulesDir = path.join(root, "modules");
  fs.mkdirSync(configDir);
  fs.mkdirSync(path.join(modulesDir, "gateway", "inbox"), { recursive: true });
  fs.writeFileSync(path.join(configDir, ".env"), envText);
  const calls = [];
  const logs = [];
  let restarts = 0;
  const env = {};
  const c = createControl({
    configDir,
    modulesDir,
    env,
    log: (m) => logs.push(m),
    getRunning: () => ({ version: "9.9.9", stage: "live" }),
    onKeysChanged: async () => restarts++,
    createClient: (opts) => ({
      request: async (m, p) => {
        calls.push({ m, p, opts });
        if (opts.onResponse) opts.onResponse(new Headers(isDemo(opts.baseUrl) ? { "X-TDC-OpenDental": "demo" } : {}), 200);
        return answer(m, p);
      },
    }),
  });
  const box = path.join(modulesDir, "gateway");
  const status = () => JSON.parse(fs.readFileSync(path.join(box, "status.json"), "utf8"));
  return { c, box, configDir, env, calls, logs, status, restarts: () => restarts };
}

test("keys: moved from the drop box into /config/.env, the file deleted, a harmless check, status.json without keys", async (t) => {
  const s = setup(t);
  const dev = "DeveloperKey1234abcd";
  const cust = "CustomerKey5678wxyz";
  fs.writeFileSync(path.join(s.box, "inbox", "opendental.env"), `﻿OD_DEVELOPER_KEY=${dev}\r\nOD_CUSTOMER_KEY="${cust}"\r\n`);
  assert.equal(await s.c.poll(), "keys");
  assert.ok(!fs.existsSync(path.join(s.box, "inbox", "opendental.env")));
  const env = parseEnv(fs.readFileSync(path.join(s.configDir, ".env"), "utf8"));
  assert.deepEqual(env, { OD_BASE_URL: "http://192.0.2.1:30223/api/v1", LAB_SYNC_SECRET: "keepme", OD_DEVELOPER_KEY: dev, OD_CUSTOMER_KEY: cust });
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(s.configDir, ".env")).mode & 0o077, 0);
  assert.equal(s.restarts(), 1);
  assert.ok(s.calls.length >= 1 && s.calls.every((x) => x.m === "GET" && (x.p === "/providers" || x.p === "/preferences")), "only the provider list and the tooth-numbering setting (staff and office, not patients)");
  assert.ok(fs.existsSync(path.join(s.box, "providers.json")), "and providers.json once the keys work");
  assert.equal(s.calls[0].opts.developerKey, dev);
  const st = s.status();
  assert.equal(st.opendental, "ok");
  assert.equal(st.version, "9.9.9");
  assert.equal(st.stage, "live");
  assert.ok(st.keysSetAt && st.testedAt);
  const everything = fs.readFileSync(path.join(s.box, "status.json"), "utf8") + s.logs.join("\n");
  assert.ok(!everything.includes(dev) && !everything.includes(cust), "no key in status.json or the log");
  assert.ok(!fs.readdirSync(s.box).some((n) => n.includes("tmp")));
});

test("status: wrong-key, unreachable, not-set; test-now is answered and deleted", async (t) => {
  let answer = async () => {
    throw new ODError("bad", { status: 401 });
  };
  const s = setup(t, { answer: () => answer(), envText: "OD_DEVELOPER_KEY=DeveloperKey1234abcd\nOD_CUSTOMER_KEY=CustomerKey5678wxyz\n" });
  fs.writeFileSync(path.join(s.box, "inbox", "test-now"), "");
  assert.equal(await s.c.poll(), "tested");
  assert.ok(!fs.existsSync(path.join(s.box, "inbox", "test-now")));
  assert.equal(s.status().opendental, "wrong-key");
  answer = async () => {
    throw new ODError("down", { code: "unreachable" });
  };
  assert.equal(await s.c.test(), "unreachable");
  assert.equal(await s.c.poll(), "idle");

  const n = setup(t, { envText: "" });
  assert.equal(await n.c.test(), "not-set");
  assert.equal(n.calls.length, 0, "no call without keys");
});

test("the drop box refuses links, big files, odd characters and empty files, and still deletes them", async (t) => {
  const s = setup(t);
  const inbox = path.join(s.box, "inbox", "opendental.env");
  const before = fs.readFileSync(path.join(s.configDir, ".env"), "utf8");
  for (const [label, write] of [
    ["odd characters", () => fs.writeFileSync(inbox, "OD_DEVELOPER_KEY=abc def ghi jkl\nOD_CUSTOMER_KEY=x\n")],
    ["too large", () => fs.writeFileSync(inbox, "OD_DEVELOPER_KEY=" + "a".repeat(5000))],
    ["no keys", () => fs.writeFileSync(inbox, "SOMETHING_ELSE=1\n")],
    ["a bad address", () => fs.writeFileSync(inbox, "OD_BASE_URL=file:///etc/passwd\nOD_DEVELOPER_KEY=DeveloperKey1234abcd\n")],
    ["an address with a password", () => fs.writeFileSync(inbox, "OD_BASE_URL=http://u:p@192.0.2.1/api/v1\n")],
  ]) {
    write();
    assert.equal(await s.c.poll(), "idle", label);
    assert.ok(!fs.existsSync(inbox), `${label}: deleted`);
    assert.equal(fs.readFileSync(path.join(s.configDir, ".env"), "utf8"), before, `${label}: .env unchanged`);
  }
  if (process.platform !== "win32") {
    fs.symlinkSync(path.join(s.configDir, ".env"), inbox);
    assert.equal(await s.c.poll(), "idle");
    assert.ok(!fs.existsSync(inbox));
    assert.equal(fs.readFileSync(path.join(s.configDir, ".env"), "utf8"), before, "a link isn't followed");
  }
  assert.ok(s.logs.every((l) => /not used/.test(l)));
  assert.equal(s.restarts(), 0);
});

test("no shared folder: nothing happens", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "odg-control-none-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const c = createControl({ configDir: root, modulesDir: path.join(root, "nope") });
  assert.equal(await c.poll(), "no-box");
});

test("updateEnvFile keeps other lines and comments", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "odg-envfile-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = path.join(root, ".env");
  fs.writeFileSync(f, "# comment\nOD_BASE_URL=http://x\nOD_DEVELOPER_KEY=old\n");
  updateEnvFile(f, { OD_DEVELOPER_KEY: "new", OD_CUSTOMER_KEY: "c" });
  assert.equal(fs.readFileSync(f, "utf8"), "# comment\nOD_BASE_URL=http://x\nOD_DEVELOPER_KEY=new\nOD_CUSTOMER_KEY=c\n");
});

test("the drop box can also set the Open Dental address (OD_BASE_URL)", async (t) => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.box, "inbox", "opendental.env"), "OD_BASE_URL=http://192.168.1.201:30223/api/v1/\n");
  assert.equal(await s.c.poll(), "keys");
  assert.equal(parseEnv(fs.readFileSync(path.join(s.configDir, ".env"), "utf8")).OD_BASE_URL, "http://192.168.1.201:30223/api/v1");
  assert.equal(s.restarts(), 1);
});

test("providers.json (plan #87): staff only, six fields, Open Dental's colour as #RRGGBB; never the SSN or birthdate", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "odg-prov-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, "gateway");
  const modulesDir = path.join(root, "module-settings");
  fs.mkdirSync(configDir);
  fs.mkdirSync(path.join(modulesDir, "gateway"), { recursive: true });
  const rows = [
    { ProvNum: 4, Abbr: "HYG2", FName: "Fake", LName: "Hygienist", PreferredName: "", IsSecondary: "true", provColor: "164,164,255", IsHidden: "false", SSN: "000-00-0000", Birthdate: "1980-01-01", StateLicense: "X1" },
    { ProvNum: 1, Abbr: "DOC1", FName: "Pat", LName: "Example", PreferredName: "Dr. Example", IsSecondary: "false", provColor: "0,0,255", IsHidden: "true", SSN: "000-00-0001" },
  ];
  const c = createControl({ configDir, modulesDir, env: {}, createClient: () => ({ getAll: async (p) => (assert.equal(p, "/providers"), { rows, truncated: false }) }) });
  assert.equal(await c.writeProviders(), false, "no keys, no call");
  assert.ok(!fs.existsSync(path.join(modulesDir, "gateway", "providers.json")));
  fs.writeFileSync(path.join(configDir, ".env"), "OD_DEVELOPER_KEY=DeveloperKey1234abcd\nOD_CUSTOMER_KEY=CustomerKey5678wxyz\n");
  assert.equal(await c.writeProviders(), true);
  const text = fs.readFileSync(path.join(modulesDir, "gateway", "providers.json"), "utf8");
  const out = JSON.parse(text);
  assert.ok(out.updatedAt);
  assert.deepEqual(out.providers, [
    { provNum: 1, abbr: "DOC1", name: "Dr. Example", odColor: "#0000FF", hidden: true, hygienist: false },
    { provNum: 4, abbr: "HYG2", name: "Fake Hygienist", odColor: "#A4A4FF", hidden: false, hygienist: true },
  ]);
  for (const bad of ["000-00-000", "1980-01-01", "X1", "SSN", "Birthdate"]) assert.ok(!text.includes(bad), bad);
});

test("odColor: Open Dental's comma string, an ARGB number, or nothing", () => {
  const { odColor } = require("../gateway/control");
  assert.equal(odColor("164,164,255"), "#A4A4FF");
  assert.equal(odColor("0,128,0"), "#008000");
  assert.equal(odColor(-16776961), "#0000FF");
  assert.equal(odColor(""), null);
  assert.equal(odColor("300,0,0"), null);
  assert.equal(odColor("blue"), null);
});

const DEMO_URL = "http://127.0.0.1:30223/api/v1";
const REAL_KEYS = "OD_BASE_URL=http://192.0.2.1:30223/api/v1\nOD_DEVELOPER_KEY=DeveloperKey1234abcd\nOD_CUSTOMER_KEY=CustomerKey5678wxyz\n";

test("demo switch (#145): address only + it answers as the demo = real keys removed, never sent to it; status demo", async (t) => {
  const s = setup(t, { envText: REAL_KEYS, isDemo: (u) => u === DEMO_URL });
  fs.writeFileSync(path.join(s.box, "inbox", "opendental.env"), `OD_BASE_URL=${DEMO_URL}\n`);
  assert.equal(await s.c.poll(), "keys");
  const env = parseEnv(fs.readFileSync(path.join(s.configDir, ".env"), "utf8"));
  assert.deepEqual(env, { OD_BASE_URL: DEMO_URL });
  assert.ok(s.calls.every((x) => x.opts.developerKey === "tdc-demo-only" && x.opts.customerKey === "tdc-demo-only"), "the real keys never went to the demo");
  assert.deepEqual([s.status().opendental, s.status().stage], ["demo", "design"]);
  assert.ok(fs.existsSync(path.join(s.box, "providers.json")));

  // Back to the real one: address and keys, as before.
  fs.writeFileSync(path.join(s.box, "inbox", "opendental.env"), REAL_KEYS);
  assert.equal(await s.c.poll(), "keys");
  assert.deepEqual([s.status().opendental, s.status().stage], ["ok", "live"]);
});

test("demo switch: an address that isn't the demo is just a new address; the keys stay", async (t) => {
  const s = setup(t, { envText: REAL_KEYS });
  fs.writeFileSync(path.join(s.box, "inbox", "opendental.env"), "OD_BASE_URL=http://192.0.2.9:30223/api/v1\n");
  assert.equal(await s.c.poll(), "keys");
  const env = parseEnv(fs.readFileSync(path.join(s.configDir, ".env"), "utf8"));
  assert.equal(env.OD_BASE_URL, "http://192.0.2.9:30223/api/v1");
  assert.equal(env.OD_DEVELOPER_KEY, "DeveloperKey1234abcd");
  assert.equal(s.status().opendental, "ok");
});

test("Reset demo data (#145): only on the demo; a real Open Dental is never asked to reset", async (t) => {
  const demo = setup(t, { envText: `OD_BASE_URL=${DEMO_URL}\n`, isDemo: () => true });
  fs.writeFileSync(path.join(demo.box, "inbox", "demo-reset"), "");
  assert.equal(await demo.c.poll(), "demo-reset");
  assert.ok(!fs.existsSync(path.join(demo.box, "inbox", "demo-reset")));
  assert.ok(demo.calls.some((x) => x.m === "POST" && x.p === "/tdc-demo/reset"));
  assert.equal(demo.status().demoReset.result, "ok");
  await demo.c.test();
  assert.equal(demo.status().demoReset.result, "ok", "kept across tests");

  const real = setup(t, { envText: REAL_KEYS });
  fs.writeFileSync(path.join(real.box, "inbox", "demo-reset"), "");
  assert.equal(await real.c.poll(), "demo-reset");
  assert.equal(real.status().demoReset.result, "not-demo");
  assert.ok(real.calls.every((x) => x.m === "GET" && x.p === "/providers"), "only the harmless provider list");

  const broken = setup(t, { envText: `OD_BASE_URL=${DEMO_URL}\n`, isDemo: () => true, answer: async (m) => { if (m === "POST") throw new Error("nope"); return []; } });
  fs.writeFileSync(path.join(broken.box, "inbox", "demo-reset"), "");
  await broken.c.poll();
  assert.equal(broken.status().demoReset.result, "failed");
});


test("office.json (dental-office-suite#460): the office's tooth numbering from Open Dental, written with providers.json", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "odg-office-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, "gateway");
  const modulesDir = path.join(root, "module-settings");
  fs.mkdirSync(configDir);
  fs.mkdirSync(path.join(modulesDir, "gateway"), { recursive: true });
  fs.writeFileSync(path.join(configDir, ".env"), "OD_DEVELOPER_KEY=DeveloperKey1234abcd\nOD_CUSTOMER_KEY=CustomerKey5678wxyz\n");
  let value = "0";
  let fail = false;
  const asked = [];
  const client = {
    getAll: async () => ({ rows: [], truncated: false }),
    request: async (m, p, o) => {
      asked.push([m, p, o.params.PrefName]);
      if (fail) throw new Error("Open Dental is down");
      return [{ PrefNum: 1, PrefName: "UseInternationalToothNumbers", ValueString: value }];
    },
  };
  const c = createControl({ configDir, modulesDir, env: {}, createClient: () => client });
  const file = path.join(modulesDir, "gateway", "office.json");
  assert.equal(await c.writeProviders(), true);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).teeth, "universal");
  assert.deepEqual(asked[0], ["GET", "/preferences", "UseInternationalToothNumbers"]);
  value = "1";
  await c.writeProviders();
  const out = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(out.teeth, "fdi");
  assert.deepEqual(Object.keys(out).sort(), ["teeth", "updatedAt"], "only the setting");
  fail = true;
  await c.writeProviders();
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).teeth, "fdi", "kept when Open Dental doesn't answer");
});
