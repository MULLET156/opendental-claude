"use strict";
// The gateway's side of "every key is entered in the Dashboard" (TDC-Office-Plan issue #70).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createControl, parseEnv, updateEnvFile } = require("../gateway/control");
const { ODError } = require("../core/odclient");

function setup(t, { answer = async () => [{ ProvNum: 1 }], envText = "OD_BASE_URL=http://192.0.2.1:30223/api/v1\nLAB_SYNC_SECRET=keepme\n" } = {}) {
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
    createClient: (opts) => ({ request: async (m, p) => (calls.push({ m, p, opts }), answer()) }),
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
  assert.deepEqual(s.calls.map((x) => [x.m, x.p]), [["GET", "/providers"]], "only the provider list (staff, not patients)");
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
