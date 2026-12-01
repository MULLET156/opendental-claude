"use strict";
// The gateway's part of the settings backup (TDC-Office-Plan #77, opendental-claude #26). Fake data only.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { sealPart, openPart, handleBackupInbox, AAD } = require("../gateway/backup");
const { parseEnv } = require("../gateway/control");
const { validateConfig, hashKey } = require("../gateway/config");
const { presetApp } = require("../gateway/presets");
const { createRunner } = require("../gateway/runner");
const vector = require("./fixtures/backup-vector-gateway.json");

const DEV = "FakeDeveloperKey1234";
const CUST = "FakeCustomerKey56789";

function install(t, { stage = "live", withConfig = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "odg-backup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, "gateway");
  const box = path.join(root, "modules", "gateway");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(path.join(box, "inbox"), { recursive: true });
  if (withConfig) {
    const cfg = {
      stage,
      listen: { host: "127.0.0.1", port: 8787 },
      apps: [presetApp("numbers", "numbers", hashKey("odg_" + "n".repeat(43)))],
      labSync: { enabled: true, trackerUrl: "https://tracker.example.com/od-sync.php", syncFrom: "2026-11-14", inHouseLabs: [1], patientFormat: "initial-last" },
    };
    fs.writeFileSync(path.join(configDir, "gateway.config.json"), JSON.stringify(cfg));
    fs.writeFileSync(path.join(configDir, ".env"), `OD_BASE_URL=http://192.0.2.1:30223/api/v1\nOD_DEVELOPER_KEY=${DEV}\nOD_CUSTOMER_KEY=${CUST}\nLAB_SYNC_SECRET=${"s".repeat(64)}\n`);
  }
  const statuses = [];
  const logs = [];
  let restored = 0;
  const ctx = {
    box,
    configDir,
    env: {},
    version: "0.21.0",
    stage: () => stage,
    setStatus: (f) => statuses.push(f),
    afterRestore: async () => restored++,
    log: (m) => logs.push(m),
  };
  return { root, configDir, box, ctx, statuses, logs, restored: () => restored };
}

const request = (id, key, extra = {}) => JSON.stringify({ id, key: key.toString("base64"), aad: AAD, ...extra });

test("the format: AES-256-GCM, 12-byte IV, AAD tdc-office-backup/1/gateway, over gzip(JSON) (fixed test vector)", () => {
  const key = Buffer.from(vector.key, "base64");
  assert.equal(vector.aad, "tdc-office-backup/1/gateway");
  assert.deepEqual(openPart(vector.part, key), vector.contents);
  // The cipher step on its own, byte for byte.
  const c = crypto.createCipheriv("aes-256-gcm", key, Buffer.from(vector.iv, "base64"));
  c.setAAD(Buffer.from(AAD));
  const data = Buffer.concat([c.update(Buffer.from(vector.plaintextGzipBase64, "base64")), c.final()]);
  assert.equal(data.toString("base64"), vector.part.data);
  assert.equal(c.getAuthTag().toString("base64"), vector.part.tag);
  assert.deepEqual(JSON.parse(zlib.gunzipSync(Buffer.from(vector.plaintextGzipBase64, "base64"))), vector.contents);
  // A wrong key or additional data doesn't open it.
  assert.throws(() => openPart(vector.part, crypto.randomBytes(32)));
  assert.throws(() => openPart(vector.part, key, { aad: "tdc-office-backup/1/dashboard" }));
  const p = sealPart({ a: 1 }, key);
  assert.deepEqual(openPart(p, key), { a: 1 });
});

test("backup then restore onto a fresh install: config and keys back, every app with a fresh key; nothing logged but the id", async (t) => {
  const a = install(t);
  const key = crypto.randomBytes(32);
  fs.writeFileSync(path.join(a.box, "inbox", "backup-b1.json"), request("b1", key));
  assert.equal(await handleBackupInbox(a.ctx), "backup");
  assert.ok(!fs.existsSync(path.join(a.box, "inbox", "backup-b1.json")), "the request is deleted");
  const partFile = path.join(a.box, "outbox", "backup-b1.part");
  if (process.platform !== "win32") assert.equal(fs.statSync(partFile).mode & 0o077, 0);
  assert.equal(a.statuses.at(-1).backup.result, "ok");
  assert.equal(a.statuses.at(-1).backup.id, "b1");
  const part = JSON.parse(fs.readFileSync(partFile, "utf8"));
  const inside = openPart(part, key);
  assert.equal(inside.stage, "live");
  assert.ok(inside.config.apps.every((x) => !("keyHash" in x)), "no module key hashes");
  assert.deepEqual(inside.keys, { OD_BASE_URL: "http://192.0.2.1:30223/api/v1", OD_DEVELOPER_KEY: DEV, OD_CUSTOMER_KEY: CUST, LAB_SYNC_SECRET: "s".repeat(64) });
  assert.ok(!a.logs.join("\n").includes(DEV) && !a.logs.join("\n").includes(key.toString("base64")));

  const b = install(t, { withConfig: false });
  fs.writeFileSync(path.join(b.box, "inbox", "restore-r1.part"), JSON.stringify(part));
  fs.writeFileSync(path.join(b.box, "inbox", "restore-r1.json"), request("r1", key));
  assert.equal(await handleBackupInbox(b.ctx), "restore");
  assert.deepEqual(fs.readdirSync(path.join(b.box, "inbox")), [], "both inbox files deleted");
  assert.equal(b.statuses.at(-1).restore.result, "ok");
  assert.equal(b.restored(), 1, "then fresh module keys, a restart and the connection test");
  const cfg = validateConfig(JSON.parse(fs.readFileSync(path.join(b.configDir, "gateway.config.json"), "utf8")));
  assert.equal(cfg.labSync.trackerUrl, "https://tracker.example.com/od-sync.php");
  assert.equal(cfg.apps[0].name, "numbers");
  const orig = JSON.parse(fs.readFileSync(path.join(a.configDir, "gateway.config.json"), "utf8")).apps[0].keyHash;
  assert.notEqual(cfg.apps[0].keyHash, orig, "a fresh key, never the old one");
  assert.deepEqual(parseEnv(fs.readFileSync(path.join(b.configDir, ".env"), "utf8")), inside.keys);
  assert.ok(!b.logs.join("\n").includes(DEV));
});

test("restore: demo/real only warns (#77); refuses a newer gateway's part, a wrong key, and bad requests; files are deleted anyway", async (t) => {
  const a = install(t);
  fs.writeFileSync(path.join(a.box, "status.json"), JSON.stringify({ opendental: "ok" }));
  const key = crypto.randomBytes(32);
  fs.writeFileSync(path.join(a.box, "inbox", "backup-b2.json"), request("b2", key));
  await handleBackupInbox(a.ctx);
  const part = fs.readFileSync(path.join(a.box, "outbox", "backup-b2.part"), "utf8");
  assert.equal(openPart(JSON.parse(part), key).opendental, "real");

  // A backup made on the real Open Dental, restored onto a gateway now on the demo: done, with a warning.
  const demo = install(t, { stage: "design", withConfig: false });
  fs.writeFileSync(path.join(demo.box, "status.json"), JSON.stringify({ opendental: "demo" }));
  fs.writeFileSync(path.join(demo.box, "inbox", "restore-r2.part"), part);
  fs.writeFileSync(path.join(demo.box, "inbox", "restore-r2.json"), request("r2", key));
  await handleBackupInbox(demo.ctx);
  const st = demo.statuses.at(-1).restore;
  assert.deepEqual([st.result, st.warning, st.opendental], ["ok", "demo-real-mismatch", { backup: "real", now: "demo" }]);
  assert.deepEqual(fs.readdirSync(path.join(demo.box, "inbox")), []);

  const older = install(t, { withConfig: false });
  older.ctx.version = "0.1.0";
  fs.writeFileSync(path.join(older.box, "inbox", "restore-r3.part"), part);
  fs.writeFileSync(path.join(older.box, "inbox", "restore-r3.json"), request("r3", key));
  await handleBackupInbox(older.ctx);
  assert.equal(older.statuses.at(-1).restore.result, "failed");
  assert.match(older.logs.join("\n"), /newer gateway/);

  const wrong = install(t, { withConfig: false });
  fs.writeFileSync(path.join(wrong.box, "inbox", "restore-r4.part"), part);
  fs.writeFileSync(path.join(wrong.box, "inbox", "restore-r4.json"), request("r4", crypto.randomBytes(32)));
  await handleBackupInbox(wrong.ctx);
  assert.equal(wrong.statuses.at(-1).restore.result, "failed");
  assert.deepEqual(fs.readdirSync(path.join(wrong.box, "inbox")), []);

  for (const [name, body] of [
    ["backup-b3.json", JSON.stringify({ id: "b3", key: "c2hvcnQ=" })],
    ["backup-b4.json", JSON.stringify({ id: "other", key: key.toString("base64") })],
    ["backup-b5.json", JSON.stringify({ id: "b5", key: key.toString("base64"), aad: "something-else" })],
    ["backup-b6.json", "not json"],
  ]) {
    fs.writeFileSync(path.join(a.box, "inbox", name), body);
    await handleBackupInbox(a.ctx);
    assert.equal(a.statuses.at(-1).backup.result, "failed", name);
    assert.ok(!fs.existsSync(path.join(a.box, "inbox", name)), `${name} deleted`);
  }
  assert.ok(!a.logs.join("\n").includes(key.toString("base64")));
});

test("through the runner: a restore on a fresh install gives the modules switched on new keys and reports in status.json", async (t) => {
  const a = install(t);
  a.ctx.version = require("../package.json").version;
  const key = crypto.randomBytes(32);
  fs.writeFileSync(path.join(a.box, "inbox", "backup-b7.json"), request("b7", key));
  await handleBackupInbox(a.ctx);
  const part = fs.readFileSync(path.join(a.box, "outbox", "backup-b7.part"), "utf8");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "odg-restore-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, "gateway");
  const modulesDir = path.join(root, "modules");
  const box = path.join(modulesDir, "gateway");
  fs.mkdirSync(path.join(box, "inbox"), { recursive: true });
  fs.mkdirSync(configDir);
  fs.writeFileSync(path.join(modulesDir, "enabled.json"), JSON.stringify({ numbers: true }));
  const port = await new Promise((r) => {
    const x = net.createServer().listen(0, "127.0.0.1", () => {
      const p = x.address().port;
      x.close(() => r(p));
    });
  });
  const runner = createRunner({ configDir, modulesDir, env: { PATH: process.env.PATH, TDC_STAGE: "live", AUTO_UPDATE: "off", GATEWAY_PORT: String(port) }, startupMs: 15000, quiet: true });
  t.after(() => runner.stop());
  runner.start();
  const stop = runner.watchDashboard({ pollMs: 100 });
  t.after(() => stop && stop());
  fs.writeFileSync(path.join(box, "inbox", "restore-r9.part"), part);
  fs.writeFileSync(path.join(box, "inbox", "restore-r9.json"), request("r9", key));
  const status = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(box, "status.json"), "utf8"));
    } catch {
      return {};
    }
  };
  const until = Date.now() + 20000;
  while (Date.now() < until && !(status().restore && status().opendental && status().testedAt > status().restore.at)) await new Promise((r) => setTimeout(r, 100));
  assert.equal(status().restore.result, "ok");
  assert.equal(status().opendental, "unreachable", "tested with the restored keys (the fake address isn't there)");
  const env = parseEnv(fs.readFileSync(path.join(modulesDir, "numbers", "module.env"), "utf8"));
  const cfg = JSON.parse(fs.readFileSync(path.join(configDir, "gateway.config.json"), "utf8"));
  assert.equal(cfg.apps.find((x) => x.name === "numbers").keyHash, hashKey(env.GATEWAY_KEY), "a fresh key for the module that's on");
  assert.equal(parseEnv(fs.readFileSync(path.join(configDir, ".env"), "utf8")).OD_DEVELOPER_KEY, DEV);
});

test("the Dashboard's own test vector (TDC-Dental-Dashboard, gateway entries) opens here, and restores", async (t) => {
  const d = require("./fixtures/backup-vector-dashboard.json");
  const key = Buffer.from(d.key, "base64");
  assert.equal(d.aad, AAD);
  assert.deepEqual(openPart(d.part, key), d.contents);
  const c = crypto.createCipheriv("aes-256-gcm", key, Buffer.from(d.iv, "base64"));
  c.setAAD(Buffer.from(AAD));
  assert.equal(Buffer.concat([c.update(Buffer.from(d.plaintextGzipBase64, "base64")), c.final()]).toString("base64"), d.part.data);
  assert.equal(c.getAuthTag().toString("base64"), d.part.tag);

  // Restore it into a fresh design-stage gateway: empty app list, Open Dental keys back.
  const b = install(t, { stage: d.contents.stage, withConfig: false });
  b.ctx.version = d.contents.version;
  fs.writeFileSync(path.join(b.box, "inbox", "restore-dv.part"), JSON.stringify(d.part));
  fs.writeFileSync(path.join(b.box, "inbox", "restore-dv.json"), request("dv", key));
  assert.equal(await handleBackupInbox(b.ctx), "restore");
  assert.equal(b.statuses.at(-1).restore.result, "ok");
  const cfg = validateConfig(JSON.parse(fs.readFileSync(path.join(b.configDir, "gateway.config.json"), "utf8")));
  assert.equal(cfg.stage, "design");
  assert.deepEqual(cfg.apps, []);
  assert.deepEqual(parseEnv(fs.readFileSync(path.join(b.configDir, ".env"), "utf8")), d.contents.keys);
});
