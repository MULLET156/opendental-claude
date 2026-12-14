"use strict";
// One-file install: the gateway makes and revokes module keys from the Dashboard's switches (#25).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { syncModuleKeys, readEnabled, initialConfig, ensureConfig } = require("../gateway/module-keys");
const { validateConfig, hashKey } = require("../gateway/config");
const { parseEnv } = require("../gateway/control");
const { presetApp } = require("../gateway/presets");
const { createRunner } = require("../gateway/runner");

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "odg-mk-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, "gateway");
  const modulesDir = path.join(root, "modules");
  fs.mkdirSync(configDir);
  fs.mkdirSync(modulesDir);
  const cfgFile = path.join(configDir, "gateway.config.json");
  const cfg = () => JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  const env = (id) => parseEnv(fs.readFileSync(path.join(modulesDir, id, "module.env"), "utf8"));
  const enable = (o) => fs.writeFileSync(path.join(modulesDir, "enabled.json"), JSON.stringify(o));
  return { root, configDir, modulesDir, cfgFile, cfg, env, enable };
}

test("enabled.json: the accepted shapes", (t) => {
  const s = setup(t);
  assert.equal(readEnabled(s.modulesDir), null, "no file");
  for (const [shape, want] of [
    [{ daysheet: true, voice: false }, [["daysheet", true], ["voice", false]]],
    [{ modules: { numbers: { enabled: true }, finder: { on: false } } }, [["numbers", true], ["finder", false]]],
    [{ enabled: ["daysheet", "numbers"] }, [["daysheet", true], ["numbers", true]]],
    [["voice", "../etc", "Bad Id"], [["voice", true]]],
  ]) {
    s.enable(shape);
    assert.deepEqual([...readEnabled(s.modulesDir)], want);
  }
});

test("switched on: a key with the module's preset in module.env (MODULE_SECRET kept); off: revoked; unknown modules and other apps untouched", (t) => {
  const s = setup(t);
  const other = presetApp("lab-script", "numbers", hashKey("odg_" + "x".repeat(43)));
  const oldDaysheet = presetApp("daysheet", "daysheet", hashKey("odg_" + "y".repeat(43))); // from cli init; its key is unknown here
  fs.writeFileSync(s.cfgFile, JSON.stringify({ stage: "live", apps: [oldDaysheet, other] }));
  fs.mkdirSync(path.join(s.modulesDir, "daysheet"));
  fs.writeFileSync(path.join(s.modulesDir, "daysheet", "module.env"), "MODULE_SECRET=from-the-dashboard\n");
  s.enable({ daysheet: true, numbers: true, voice: false, "new-thing": true });
  const logs = [];
  let r = syncModuleKeys({ configDir: s.configDir, modulesDir: s.modulesDir, log: (m) => logs.push(m) });
  assert.deepEqual([r.changed, r.issued, r.revoked, r.skipped], [true, ["daysheet", "numbers"], [], ["new-thing"]]);
  const c = s.cfg();
  assert.equal(c.moduleKeys, "auto");
  validateConfig(c);
  const ds = c.apps.find((a) => a.name === "daysheet");
  assert.equal(ds.keyHash, hashKey(s.env("daysheet").GATEWAY_KEY));
  assert.equal(s.env("daysheet").MODULE_SECRET, "from-the-dashboard");
  assert.ok(ds.reports.includes("daysheet_goals"), "the daysheet preset");
  assert.equal(c.apps.find((a) => a.name === "numbers").keyHash, hashKey(s.env("numbers").GATEWAY_KEY));
  assert.deepEqual(c.apps.find((a) => a.name === "lab-script"), other, "an app enabled.json doesn't name is untouched");
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(s.modulesDir, "numbers", "module.env")).mode & 0o077, 0);
  const keyText = s.env("daysheet").GATEWAY_KEY + s.env("numbers").GATEWAY_KEY;
  assert.ok(!logs.join("\n").includes(s.env("daysheet").GATEWAY_KEY) && keyText.length > 80, "keys aren't logged");

  // Nothing to do the second time.
  r = syncModuleKeys({ configDir: s.configDir, modulesDir: s.modulesDir });
  assert.equal(r.changed, false);

  // Off: the app is disabled, its old key never works again, GATEWAY_KEY is removed.
  const oldKey = s.env("daysheet").GATEWAY_KEY;
  s.enable({ daysheet: false, numbers: true });
  r = syncModuleKeys({ configDir: s.configDir, modulesDir: s.modulesDir });
  assert.deepEqual(r.revoked, ["daysheet"]);
  const off = s.cfg().apps.find((a) => a.name === "daysheet");
  assert.equal(off.disabled, true);
  assert.notEqual(off.keyHash, hashKey(oldKey));
  assert.equal(s.env("daysheet").GATEWAY_KEY, undefined);
  assert.equal(s.env("daysheet").MODULE_SECRET, "from-the-dashboard");

  // On again: a new key, not the old one.
  s.enable({ daysheet: true, numbers: true });
  r = syncModuleKeys({ configDir: s.configDir, modulesDir: s.modulesDir });
  assert.deepEqual(r.issued, ["daysheet"]);
  assert.notEqual(s.env("daysheet").GATEWAY_KEY, oldKey);
  assert.equal(s.cfg().apps.find((a) => a.name === "daysheet").disabled, undefined);

  // A key edited by hand in module.env doesn't match: a fresh one replaces it.
  fs.writeFileSync(path.join(s.modulesDir, "numbers", "module.env"), "GATEWAY_KEY=odg_wrong\n");
  r = syncModuleKeys({ configDir: s.configDir, modulesDir: s.modulesDir });
  assert.deepEqual(r.issued, ["numbers"]);
});

test("new one-file install: a starting config with no apps is valid", (t) => {
  const s = setup(t);
  assert.equal(ensureConfig(s.configDir, { stage: "live" }), true);
  assert.equal(ensureConfig(s.configDir), false, "never overwrites");
  assert.deepEqual(validateConfig(s.cfg()).apps, []);
  assert.equal(initialConfig({ stage: "nonsense" }).stage, "live");
  assert.throws(() => validateConfig({ apps: [] }), /No apps configured/, "without moduleKeys: auto, an empty list is still a mistake");
});

test("through the runner: a fresh install starts, the Dashboard switches a module on, its key works; off, it doesn't", async (t) => {
  const s = setup(t);
  const port = await new Promise((r) => {
    const x = net.createServer().listen(0, "127.0.0.1", () => {
      const p = x.address().port;
      x.close(() => r(p));
    });
  });
  const runner = createRunner({ configDir: s.configDir, modulesDir: s.modulesDir, env: { PATH: process.env.PATH, TDC_STAGE: "design", AUTO_UPDATE: "off" }, startupMs: 15000, quiet: true });
  t.after(() => runner.stop());
  // The port is the only thing changed from the starting config.
  ensureConfig(s.configDir, { stage: "design" });
  const c = s.cfg();
  c.listen.port = port;
  c.auditLogDir = null;
  fs.writeFileSync(s.cfgFile, JSON.stringify(c));
  runner.start();
  const get = async (p, key) => {
    for (let i = 0; i < 150; i++) {
      try {
        return await fetch(`http://127.0.0.1:${port}${p}`, key ? { headers: { Authorization: `Bearer ${key}` } } : {});
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    throw new Error("no answer");
  };
  assert.equal((await (await get("/health")).json()).stage, "design");
  const stopWatch = runner.watchDashboard({ pollMs: 100 });
  t.after(() => stopWatch && stopWatch());

  s.enable({ numbers: true });
  const until = Date.now() + 15000;
  let key;
  while (Date.now() < until && !key) {
    try {
      key = s.env("numbers").GATEWAY_KEY;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(key, "the gateway wrote numbers/module.env");
  let ok = false;
  for (let i = 0; i < 150 && !ok; i++) {
    const r = await get("/v1/reports", key).catch(() => null);
    ok = r && r.status === 200;
    if (!ok) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ok, "after the restart the key works");

  s.enable({ numbers: false });
  let refused = false;
  for (let i = 0; i < 150 && !refused; i++) {
    const r = await get("/v1/reports", key).catch(() => null);
    refused = r && r.status === 401;
    if (!refused) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(refused, "switched off: the key is refused");
});

test("Lab Tracker gets the lab preset; Supply Room and Maintenance Tracker get no key and no log line; unknown ids are logged once", (t) => {
  const s = setup(t);
  fs.writeFileSync(s.cfgFile, JSON.stringify({ stage: "live", moduleKeys: "auto", apps: [] }));
  s.enable({ lab: true, supply: true, maintenance: true, tasks: true, "new-thing": true });
  const logs = [];
  const r = syncModuleKeys({ configDir: s.configDir, modulesDir: s.modulesDir, log: (m) => logs.push(m) });
  assert.deepEqual(r.issued, ["lab"]);
  assert.deepEqual(r.skipped, ["new-thing"]);
  const lab = s.cfg().apps.find((a) => a.name === "lab");
  assert.ok(lab.allow.some((a) => a.methods.includes("PUT") && a.paths.includes("/labcases/*")));
  assert.ok(!lab.allow.some((a) => a.methods.includes("DELETE")));
  assert.ok(!fs.existsSync(path.join(s.modulesDir, "supply", "module.env")));
  assert.ok(!fs.existsSync(path.join(s.modulesDir, "maintenance", "module.env")));
  assert.ok(!fs.existsSync(path.join(s.modulesDir, "tasks", "module.env")), "Office Tasks (tasks) needs no key");
  syncModuleKeys({ configDir: s.configDir, modulesDir: s.modulesDir, log: (m) => logs.push(m) });
  syncModuleKeys({ configDir: s.configDir, modulesDir: s.modulesDir, log: (m) => logs.push(m) });
  assert.equal(logs.filter((l) => /no gateway preset/.test(l)).length, 1, "said once, not every 5 seconds");
  assert.ok(!logs.some((l) => /supply|maintenance|tasks/.test(l)));
});

test("module keys follow the current presets (#85): old permissions are brought up to date; keys, switches and other apps are kept", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { refreshPresets, refreshPresetsInFile } = require("../gateway/module-keys");
  const { PRESETS } = require("../gateway/presets");
  const { hashKey, validateConfig } = require("../gateway/config");
  const old = {
    name: "finder",
    keyHash: hashKey("odg_test_finder_old_key_000000001"),
    allow: [{ methods: ["GET"], paths: ["/patients"] }],
    reports: ["unscheduled_treatment"], // install day: before unscheduled_by_patient/totals
  };
  const off = { name: "daysheet", keyHash: hashKey("odg_test_daysheet_key_0000000002"), disabled: true, allow: [], reports: ["daysheet"] };
  const mine = { name: "my-own-app", keyHash: hashKey("odg_test_own_app_key_0000000003"), allow: [{ methods: ["GET"], paths: ["/patients"] }], reports: [] };
  const cfg = { moduleKeys: "auto", apps: [old, off, mine] };
  assert.deepEqual(refreshPresets(cfg).sort(), ["daysheet", "finder"]);
  const f = cfg.apps[0];
  assert.ok(f.reports.includes("unscheduled_by_patient") && f.reports.includes("unscheduled_totals"));
  assert.deepEqual(f.reports, PRESETS.finder.reports);
  assert.equal(f.keyHash, old.keyHash, "same key");
  assert.equal(f.maxRows, 5000, "the Finder's row limit");
  assert.ok(JSON.stringify(f.allow).includes("/commlogs"));
  assert.equal(cfg.apps[1].disabled, true, "a switched-off module stays off");
  assert.deepEqual(cfg.apps[2], mine, "apps that aren't modules are never touched");
  assert.deepEqual(refreshPresets(cfg), [], "nothing more to do");
  assert.doesNotThrow(() => validateConfig(cfg));
  // Hand-made configs (no moduleKeys "auto") are left alone.
  const hand = { apps: [{ ...old }] };
  assert.deepEqual(refreshPresets(hand), []);
  // In the file, as the gateway does at start.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk-"));
  const file = path.join(dir, "gateway.config.json");
  fs.writeFileSync(file, JSON.stringify({ moduleKeys: "auto", apps: [old] }));
  const said = [];
  assert.deepEqual(refreshPresetsInFile(file, { log: (m) => said.push(m) }), ["finder"]);
  assert.deepEqual(said, ["module keys: updated permissions for finder"], "logged without keys");
  assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).apps[0].reports.includes("unscheduled_totals"));
  assert.deepEqual(refreshPresetsInFile(file), []);
  fs.rmSync(dir, { recursive: true, force: true });
});
