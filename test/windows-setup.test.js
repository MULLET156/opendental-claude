"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { startFakeOD } = require("./fake-od");
const { buildConfig } = require("../gateway/windows/setup-helper");
const { loadConfig, loadEnvFile } = require("../gateway/config");
const { buildGatewayWindows } = require("../scripts/build");

const HELPER = path.join(__dirname, "..", "gateway", "windows", "setup-helper.js");

function helper(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [HELPER, ...args], { env: { PATH: process.env.PATH, ...env } }, (err, stdout) => {
      resolve({ code: err ? err.code : 0, json: JSON.parse(stdout.trim()) });
    });
  });
}

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "odgw-setup-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test("setup: new config with lab sync, example apps dropped, other apps kept", () => {
  const example = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "gateway", "gateway.config.example.json"), "utf8"));
  const env = { SETUP_LABSYNC: "1", SETUP_TRACKER_URL: "https://lab.example.com/od-sync.php", SETUP_IN_HOUSE: "1, 3", SETUP_SYNC_FROM: "2026-11-16", SETUP_PATIENT_FORMAT: "initials" };
  const cfg = buildConfig(example, env);
  assert.equal(cfg.apps.length, 0);
  assert.deepEqual(cfg.labSync, { ...example.labSync, enabled: true, trackerUrl: env.SETUP_TRACKER_URL, syncFrom: "2026-11-16", inHouseLabs: [1, 3], patientFormat: "initials" });

  const withApp = buildConfig({ apps: [{ name: "x", keyHash: "sha256:" + "ab".repeat(32), allow: [] }], labSync: cfg.labSync }, { SETUP_LABSYNC: "0" });
  assert.equal(withApp.apps.length, 1);
  assert.equal(withApp.labSync.enabled, false);
  assert.equal(withApp.labSync.trackerUrl, env.SETUP_TRACKER_URL); // kept for next time
});

test("setup helper: tests keys, lists labs, writes a config the gateway accepts", async (t) => {
  const od = await startFakeOD();
  t.after(() => od.close());
  const dir = tmpDir(t);
  const config = path.join(dir, "gateway.config.json");
  // .env written the way setup.ps1 writes it (CRLF, no BOM); also try with a BOM.
  fs.writeFileSync(path.join(dir, ".env"), `\uFEFFOD_DEVELOPER_KEY=dev1\r\nOD_CUSTOMER_KEY=cust1\r\nOD_BASE_URL=${od.url}\r\nLAB_SYNC_SECRET=${"a".repeat(64)}\r\n`);

  let r = await helper(["test-od", config]);
  assert.equal(r.code, 0);
  assert.equal(r.json.ok, true);
  assert.ok(r.json.providers > 0);

  r = await helper(["labs", config]);
  assert.deepEqual(r.json.labs, [{ num: 1, name: "Smile Lab" }]); // hidden lab left out

  r = await helper(["get", config]);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.exists, false);
  assert.equal(r.json.apps, 0);
  assert.equal(r.json.labSync, null);
  assert.deepEqual(r.json.appList, []);
  assert.equal(r.json.network, false);
  assert.ok(r.json.presets.some((p) => p.name === "readonly") && !r.json.presets.some((p) => p.name === "dev"));

  r = await helper(["write", config], { SETUP_LABSYNC: "0" });
  assert.deepEqual(r.json, { ok: true, runnable: false, network: false, port: 8787, newKeys: [] });

  r = await helper(["write", config], { SETUP_LABSYNC: "1", SETUP_TRACKER_URL: "https://lab.example.com/od-sync.php", SETUP_IN_HOUSE: "1", SETUP_SYNC_FROM: "2026-11-16" });
  assert.deepEqual(r.json, { ok: true, runnable: true, network: false, port: 8787, newKeys: [] });
  const cfg = loadConfig(config);
  assert.equal(cfg.labSync.trackerUrl, "https://lab.example.com/od-sync.php");
  assert.equal(cfg.auditLogDir, path.join(dir, "logs"));

  r = await helper(["get", config]);
  assert.equal(r.json.labSync.inHouseLabs, "1");

  r = await helper(["write", config], { SETUP_LABSYNC: "1", SETUP_TRACKER_URL: "http://lab.example.com/od-sync.php", SETUP_SYNC_FROM: "2026-11-16" });
  assert.equal(r.code, 1);
  assert.match(r.json.error, /https/);

  r = await helper(["secret"]);
  assert.match(r.json.secret, /^[a-f0-9]{64}$/);
});

test("setup helper: explains bad keys and an unreachable server", async (t) => {
  const od = await startFakeOD();
  t.after(() => od.close());
  const dir = tmpDir(t);
  const config = path.join(dir, "gateway.config.json");
  od.state.failNext.push({ status: 401 });
  fs.writeFileSync(path.join(dir, ".env"), `OD_DEVELOPER_KEY=dev1\nOD_CUSTOMER_KEY=wrong\nOD_BASE_URL=${od.url}\n`);
  let r = await helper(["test-od", config]);
  assert.equal(r.code, 1);
  assert.match(r.json.error, /refused the keys/);
  assert.doesNotMatch(r.json.error, /wrong|dev1/);

  fs.writeFileSync(path.join(dir, ".env"), `OD_DEVELOPER_KEY=dev1\nOD_CUSTOMER_KEY=cust1\nOD_BASE_URL=http://127.0.0.1:1/api/v1\n`);
  r = await helper(["test-od", config]);
  assert.match(r.json.error, /Can't reach Open Dental/);
});

test(".env and config files saved by Notepad with a byte-order mark still load", (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, ".env"), "\uFEFFODGW_TEST_BOM=yes\n");
  loadEnvFile(path.join(dir, ".env"));
  assert.equal(process.env.ODGW_TEST_BOM, "yes");
  fs.writeFileSync(path.join(dir, "c.json"), '\uFEFF{"labSync":{"trackerUrl":"https://a.example.com/od-sync.php","syncFrom":"2026-11-16"}}');
  assert.equal(loadConfig(path.join(dir, "c.json")).labSync.syncFrom, "2026-11-16");
});

test("Windows download has Setup.cmd at the top and the gateway under app/", () => {
  const names = buildGatewayWindows().names;
  for (const n of ["Setup.cmd", "README.txt", "settings.txt", "app/package.json", "app/LICENSE", "app/core/odclient.js", "app/core/reports.js", "app/gateway/server.js", "app/gateway/runner.js", "app/gateway/tar.js", "app/gateway/lab-sync.js", "app/gateway/windows/setup.ps1", "app/gateway/windows/setup-helper.js", "app/gateway/windows/Setup.cmd"]) {
    assert.ok(names.includes(n), n);
  }
  assert.ok(!names.some((n) => /(^|\/)\.env$|gateway\.config\.json$|node_modules|^app\/gateway\/demo\//.test(n)));
});

test("settings.txt template has no values for keys or the secret", () => {
  const text = fs.readFileSync(path.join(__dirname, "..", "gateway", "windows", "settings.txt"), "utf8");
  for (const k of ["DEVELOPER_KEY", "CUSTOMER_KEY", "SHARED_SECRET", "LAB_TRACKER_ADDRESS", "APPS", "ALLOW_NETWORK"]) assert.match(text, new RegExp(`^${k}=$`, "m"), k);
  assert.match(text, /^LAB_SYNC=no$/m, "the lab sync (TDC Lab Tracker only) is off unless asked for");
  assert.match(text, /^OPEN_DENTAL_ADDRESS=http:\/\/127\.0\.0\.1:30223\/api\/v1$/m);
});

test("Windows gateway updates itself: the startup task runs the updater, and settings.txt can turn it off", () => {
  const ps = fs.readFileSync(path.join(__dirname, "..", "gateway", "windows", "setup.ps1"), "utf8");
  assert.match(ps, /node\\node\.exe app\\gateway\\runner\.js data >> data\\logs\\gateway\.log/);
  assert.doesNotMatch(ps, /app\\gateway\\server\.js data\\gateway\.config\.json/);
  assert.match(ps, /"AUTO_UPDATE", "UPDATE_HOUR", "APPS", "ALLOW_NETWORK", "IMAGES_FOLDER"\)/);
  assert.match(ps, /OD_IMAGES_DIR=\$\(\$map\['OD_IMAGES_DIR'\]\)/, "Setup writes the images folder (#147)");
  assert.match(ps, /AUTO_UPDATE=\$\(\$map\['AUTO_UPDATE'\]\)/);
  const settings = fs.readFileSync(path.join(__dirname, "..", "gateway", "windows", "settings.txt"), "utf8");
  assert.match(settings, /^AUTO_UPDATE=$/m);
  assert.match(settings, /^UPDATE_HOUR=$/m);
  assert.match(settings, /^IMAGES_FOLDER=$/m);
});

test("setup: APPS makes a key per new app (shown once), keeps existing keys, removes -name; ALLOW_NETWORK sets listen", async (t) => {
  const { parseApps } = require("../gateway/windows/setup-helper");
  const { refreshPresets } = require("../gateway/module-keys");
  const { PRESETS } = require("../gateway/presets");
  const { hashKey } = require("../gateway/config");
  assert.deepEqual(parseApps("My-Dash:READONLY, month_end:reports ,plain"), [
    { name: "my-dash", preset: "readonly" },
    { name: "month_end", preset: "reports" },
    { name: "plain", preset: "readonly" },
  ]);
  assert.throws(() => parseApps("x:dev"), /isn't a preset/);
  assert.throws(() => parseApps("bad name:readonly"), /usable app name/);
  assert.throws(() => parseApps("a,a"), /twice/);

  const dir = tmpDir(t);
  const config = path.join(dir, "gateway.config.json");
  fs.writeFileSync(path.join(dir, ".env"), "OD_DEVELOPER_KEY=dev1\r\nOD_CUSTOMER_KEY=cust1\r\nOD_BASE_URL=http://127.0.0.1:30223/api/v1\r\n");
  let r = await helper(["write", config], { SETUP_LABSYNC: "0", SETUP_APPS: "dash:readonly, numbers:reports", SETUP_NETWORK: "network" });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.equal(r.json.runnable, true);
  assert.equal(r.json.network, true);
  assert.equal(r.json.newKeys.length, 2);
  const [k1] = r.json.newKeys;
  assert.match(k1.key, /^odg_/);
  let cfg = JSON.parse(fs.readFileSync(config, "utf8"));
  assert.equal(cfg.listen.host, "0.0.0.0");
  const dash = cfg.apps.find((a) => a.name === "dash");
  assert.equal(dash.keyHash, hashKey(k1.key), "only the hash is stored");
  assert.ok(!fs.readFileSync(config, "utf8").includes(k1.key), "the key itself is never in the config");
  assert.equal(dash.preset, "readonly");
  assert.ok(dash.allow.every((rule) => rule.methods.every((m) => m === "GET")), "readonly never writes");
  assert.deepEqual(dash.reports, ["*"]);
  // The gateway accepts it.
  loadEnvFile(path.join(dir, ".env"));
  assert.equal(loadConfig(config).apps.length, 2);

  // Again: same names keep their keys; a preset change applies; -name removes; local only.
  r = await helper(["write", config], { SETUP_APPS: "dash:reports, -numbers", SETUP_NETWORK: "local" });
  assert.deepEqual(r.json.newKeys, []);
  cfg = JSON.parse(fs.readFileSync(config, "utf8"));
  assert.deepEqual(cfg.apps.map((a) => a.name), ["dash"]);
  assert.equal(cfg.apps[0].keyHash, hashKey(k1.key), "same key");
  assert.equal(cfg.apps[0].preset, "reports");
  assert.deepEqual(cfg.apps[0].allow, []);
  assert.equal(cfg.listen.host, "127.0.0.1");
  r = await helper(["get", config]);
  assert.deepEqual(r.json.appList, [{ name: "dash", preset: "reports" }]);

  // The gateway keeps Setup's apps up to date with their preset after an update.
  const stale = { apps: [{ ...cfg.apps[0], reports: ["production_by_day"] }] };
  assert.deepEqual(refreshPresets(stale), ["dash"]);
  assert.deepEqual(stale.apps[0].reports, PRESETS.reports.reports);
});

test("the Windows install stays in step with the gateway: every preset and setting is offered and documented", () => {
  const fsx = require("node:fs");
  const read = (f) => fsx.readFileSync(path.join(__dirname, "..", f), "utf8");
  const { PRESETS } = require("../gateway/presets");
  const { SETUP_PRESETS } = require("../gateway/windows/setup-helper");
  const settings = read("gateway/windows/settings.txt");
  const readme = read("README.md");
  const guide = read("docs/install-gateway-windows.md");
  const presets = Object.keys(PRESETS).filter((p) => p !== "dev");
  assert.deepEqual(SETUP_PRESETS, presets, "Setup offers every preset");
  for (const p of presets) {
    assert.match(settings, new RegExp(`^#\\s+${p}\\s`, "m"), `settings.txt explains the ${p} preset`);
    assert.match(readme, new RegExp(`^\\s*\\|\\s*\`${p}\`\\s*\\|`, "m"), `README's preset table lists ${p}`);
    assert.match(guide, new RegExp(`\`${p}\``), `the Windows guide mentions ${p}`);
  }
  // Every setting the gateway reads from its environment is either Setup's own or in the guide.
  const src = read("gateway/server.js") + read("gateway/runner.js");
  const vars = [...new Set([...src.matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1]))];
  const internal = ["GATEWAY_CONFIG", "GATEWAY_PARENT_PID", "OD_DEVELOPER_KEY", "OD_CUSTOMER_KEY", "OD_BASE_URL", "LAB_SYNC_SECRET"];
  for (const v of vars.filter((x) => !internal.includes(x))) assert.match(guide, new RegExp(`\`${v}\``), `the Windows guide documents ${v}`);
  // Setup keeps settings it doesn't manage itself when it rewrites data\.env.
  assert.match(read("gateway/windows/setup.ps1"), /\$known -notcontains \$k/);
});
