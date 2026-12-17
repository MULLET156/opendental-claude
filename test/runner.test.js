"use strict";
/**
 * The TrueNAS/Docker side: self-updating runner, init, tar, and the gateway's
 * protections for being reachable through a tunnel. Fake data only.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const { createRunner, compareVersions } = require("../gateway/runner");
const { tar, untar, safeName } = require("../gateway/tar");
const { buildGatewayTar } = require("../scripts/build");
const { validateConfig, hashKey } = require("../gateway/config");
const { createGateway } = require("../gateway/app");
const { createGatewayClient } = require("../core/gateway-client");

const ROOT = path.join(__dirname, "..");
const CLI = path.join(ROOT, "gateway", "cli.js");
const freePort = () =>
  new Promise((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => r(p));
    });
  });
const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "odgw-runner-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test("tar: write and read back, long names, unsafe names refused", () => {
  const long = "gateway/" + "deep/".repeat(25) + "x.js";
  const files = untar(tar([{ name: "a.txt", data: Buffer.from("A") }, { name: long, data: Buffer.from("B") }]));
  assert.deepEqual(files.map((f) => [f.name, f.data.toString()]), [["a.txt", "A"], [long, "B"]]);
  assert.equal(safeName("gateway/x.js"), "gateway/x.js");
  for (const bad of ["../x", "/etc/passwd", "a/../../b", "C:/x", "..\\x"]) assert.equal(safeName(bad), null, bad);
  const names = buildGatewayTar().names;
  for (const n of ["package.json", "core/odclient.js", "gateway/server.js", "gateway/runner.js", "gateway/tar.js"]) assert.ok(names.includes(n), n);
  assert.ok(!names.some((n) => /demo\/|windows\/|\.env$/.test(n)));
});

test("versions compare numerically", () => {
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("0.9.0-test.1", "0.1.0"), -1); // test builds never count as newer
});

test("init: config with a key per module, .env and module-keys.txt (private), refuses to overwrite", (t) => {
  const dir = tmp(t);
  let r = spawnSync(process.execPath, [CLI, "init", dir, "--stage", "design", "--modules", "daysheet,voice"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "gateway.config.json"), "utf8"));
  assert.equal(cfg.stage, "design");
  assert.deepEqual(cfg.listen, { host: "127.0.0.1", port: 8787 });
  assert.deepEqual(cfg.trustProxy, ["127.0.0.1", "::1"]);
  assert.deepEqual(cfg.apps.map((a) => a.name), ["daysheet", "voice"]);
  const keys = fs.readFileSync(path.join(dir, "module-keys.txt"), "utf8");
  const daysheetKey = keys.match(/^daysheet\s+(\S+)$/m)[1];
  assert.equal(cfg.apps[0].keyHash, hashKey(daysheetKey));
  assert.ok(!JSON.stringify(cfg).includes(daysheetKey), "the config holds only hashes");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(dir, "module-keys.txt")).mode & 0o077, 0);
    assert.equal(fs.statSync(path.join(dir, ".env")).mode & 0o077, 0);
  }
  assert.equal(spawnSync(process.execPath, [CLI, "check", path.join(dir, "gateway.config.json")]).status, 0);
  r = spawnSync(process.execPath, [CLI, "init", dir], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already exists/);
  assert.match(spawnSync(process.execPath, [CLI, "init", dir, "--force", "--modules", "nope"], { encoding: "utf8" }).stderr, /Unknown module/);
});

// ------------------------------------------------------------------ gateway protections

async function gateway(t, extra = {}) {
  const key = "k".repeat(30);
  const config = validateConfig({ auditLogDir: null, apps: [{ name: "a", keyHash: hashKey(key), allow: [{ methods: ["GET"], paths: ["/providers"] }] }], ...extra });
  const od = { request: async () => [{ ProvNum: 1 }], getAll: async () => ({ rows: [], truncated: false }), shortQuery: async () => ({ rows: [] }) };
  let clock = Date.now();
  const srv = http.createServer(createGateway({ config, od, now: () => clock }));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}`;
  return { url, key, tick: (ms) => (clock += ms) };
}

test("wrong keys: after 10 from one address, that address waits 15 minutes; /health stays open", async (t) => {
  const g = await gateway(t);
  const bad = createGatewayClient({ url: g.url, key: "w".repeat(30) });
  for (let i = 0; i < 10; i++) await assert.rejects(bad.request("GET", "/providers"), (e) => e.status === 401);
  await assert.rejects(bad.request("GET", "/providers"), (e) => e.status === 429 && /Too many wrong app keys/.test(e.message));
  // Even the right key from that address waits now.
  const good = createGatewayClient({ url: g.url, key: g.key });
  await assert.rejects(good.request("GET", "/providers"), (e) => e.status === 429);
  assert.equal((await good.health()).ok, true); // /health stays open
  g.tick(16 * 60000);
  assert.deepEqual(await good.request("GET", "/providers"), [{ ProvNum: 1 }]);
});

test("the visitor-address headers (X-Forwarded-For, CF-Connecting-IP) are trusted only from the listed proxies", async (t) => {
  // Trusted (loopback, like a Cloudflare tunnel on the same box): each visitor is counted separately.
  const g = await gateway(t, { trustProxy: ["127.0.0.1", "::1"] });
  const hit = (ip) => fetch(`${g.url}/v1/od/providers`, { headers: { Authorization: "Bearer " + "w".repeat(30), "X-Forwarded-For": ip } }).then((r) => r.status);
  for (let i = 0; i < 10; i++) assert.equal(await hit("100.64.0.1"), 401);
  assert.equal(await hit("100.64.0.1"), 429);
  assert.equal(await hit("100.64.0.2"), 401, "another visitor isn't blocked");
  // Cloudflare Tunnel's header counts too.
  const cf = (ip) => fetch(`${g.url}/v1/od/providers`, { headers: { Authorization: "Bearer " + "w".repeat(30), "CF-Connecting-IP": ip } }).then((r) => r.status);
  for (let i = 0; i < 10; i++) assert.equal(await cf("203.0.113.7"), 401);
  assert.equal(await cf("203.0.113.7"), 429);
  assert.equal(await cf("203.0.113.8"), 401);
  // Not trusted from elsewhere: the header is ignored, so all requests count as the real peer.
  const h = await gateway(t, { trustProxy: ["10.9.9.9"] });
  const hit2 = (ip) => fetch(`${h.url}/v1/od/providers`, { headers: { Authorization: "Bearer " + "w".repeat(30), "X-Forwarded-For": ip } }).then((r) => r.status);
  for (let i = 0; i < 10; i++) await hit2(`100.64.0.${i}`);
  assert.equal(await hit2("100.64.0.99"), 429, "a forged header doesn't dodge the block");
});

// ------------------------------------------------------------------ the self-updating runner

/** A copy of this repo as release version `version`, as a tar.gz (optionally with a broken server). */
function releaseTar(version, { broken = false, newModule = null } = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const files = untar(zlib.gunzipSync(buildGatewayTar().data)).map((f) => {
    if (f.name === "package.json") return { name: f.name, data: Buffer.from(JSON.stringify({ ...pkg, version })) };
    if (broken && f.name === "gateway/server.js") return { name: f.name, data: Buffer.from("process.exit(3)") };
    // A release that knows a module the image doesn't (#124).
    if (newModule && f.name === "gateway/module-keys.js") {
      const s = f.data.toString("utf8");
      if (!s.includes('  notes: "notes",')) throw new Error("module-keys.js changed: update this test");
      return { name: f.name, data: Buffer.from(s.replace('  notes: "notes",', `  notes: "notes",\n  ${newModule}: "daysheet",`)) };
    }
    return f;
  });
  return zlib.gzipSync(tar(files));
}

/** A stand-in for GitHub's API and release downloads. */
async function fakeGitHub(t) {
  const state = { release: null, files: {}, tags: {} };
  const srv = http.createServer((req, res) => {
    // Rate-limited API (403) and the release pages it falls back to (#rate-limit, 2026-12-17).
    if (state.rateLimited && req.url.startsWith("/repos/")) return res.writeHead(403).end("API rate limit exceeded");
    const web = "/MULLET156/opendental-claude/releases";
    if (req.url === `${web}/latest`) {
      if (!state.release) return res.writeHead(404).end();
      return res.writeHead(302, { location: `${web}/tag/${state.release.tag_name}` }).end();
    }
    if (req.url.startsWith(`${web}/tag/`)) return res.writeHead(state.tags[req.url.slice(web.length + 5)] ? 200 : 404).end("<html></html>");
    const dl = req.url.match(/^\/MULLET156\/opendental-claude\/releases\/download\/v([^/]+)\/(.+)$/);
    if (dl) {
      const f = dl[2] === "SHA256SUMS" ? state.files[`/dl/${dl[1]}/SHA256SUMS`] : state.files[`/dl/${dl[2]}`];
      return f ? res.writeHead(200).end(f) : res.writeHead(404).end();
    }
    if (req.url === "/repos/MULLET156/opendental-claude/releases/latest") {
      if (!state.release) return res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(state.release));
    }
    const tag = req.url.match(/^\/repos\/MULLET156\/opendental-claude\/releases\/tags\/(v[^/]+)$/);
    if (tag) {
      if (!state.tags[tag[1]]) return res.writeHead(404).end();
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(state.tags[tag[1]]));
    }
    const f = state.files[req.url];
    if (!f) return res.writeHead(404).end();
    res.writeHead(200);
    res.end(f);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  state.publish = (version, tgz, { badSum = false, prerelease = false, keepLatest = false } = {}) => {
    const name = `opendental-gateway-${version}.tar.gz`;
    const sum = badSum ? "0".repeat(64) : crypto.createHash("sha256").update(tgz).digest("hex");
    state.files[`/dl/${name}`] = tgz;
    state.files[`/dl/${version}/SHA256SUMS`] = Buffer.from(`${sum}  ${name}\n`);
    const rel = { tag_name: `v${version}`, prerelease, draft: false, assets: [{ name, browser_download_url: `${base}/dl/${name}` }, { name: "SHA256SUMS", browser_download_url: `${base}/dl/${version}/SHA256SUMS` }] };
    state.tags[`v${version}`] = rel;
    if (!keepLatest) state.release = rel;
  };
  return { base, state };
}

async function setupRunner(t, env = {}, { modules = false, keys = true, baseUrl = "http://127.0.0.1:9/api/v1" } = {}) {
  const dir = tmp(t);
  const modulesDir = modules ? path.join(tmp(t), "modules") : path.join(dir, "no-such-folder");
  if (modules) fs.mkdirSync(path.join(modulesDir, "gateway", "inbox"), { recursive: true });
  const port = await freePort();
  spawnSync(process.execPath, [CLI, "init", dir, "--modules", "daysheet"]);
  const cfgFile = path.join(dir, "gateway.config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  cfg.listen.port = port;
  cfg.auditLogDir = null;
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  fs.writeFileSync(path.join(dir, ".env"), `OD_BASE_URL=${baseUrl}\n` + (keys ? "OD_DEVELOPER_KEY=testDeveloperKey\nOD_CUSTOMER_KEY=testCustomerKey\n" : ""));
  const gh = await fakeGitHub(t);
  const runner = createRunner({ configDir: dir, env: { PATH: process.env.PATH, UPDATE_API: gh.base, UPDATE_WEB: gh.base, ...env }, startupMs: 15000, quiet: true, modulesDir });
  t.after(() => runner.stop());
  const health = async () => {
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`);
        if (r.ok) return r.json();
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("gateway never answered");
  };
  return { dir, gh, runner, health, modulesDir, port };
}

test("runner: update, then a broken release rolls back and is never retried; bad checksums and test builds are ignored", async (t) => {
  const { dir, gh, runner, health } = await setupRunner(t);
  const baked = require("../package.json").version;
  runner.start();
  assert.equal((await health()).version, baked);

  // Older or equal: nothing to do. Test builds (prereleases) never count.
  gh.state.publish(baked, releaseTar(baked));
  assert.equal(await runner.checkForUpdate(), "current");
  gh.state.publish("98.0.0", releaseTar("98.0.0"), { prerelease: true });
  assert.equal(await runner.checkForUpdate(), "current");

  // A good new release: downloaded, checked, switched, healthy.
  gh.state.publish("98.0.0", releaseTar("98.0.0"));
  assert.equal(await runner.checkForUpdate(), "updated:98.0.0");
  assert.equal((await health()).version, "98.0.0");
  assert.equal(runner.activeDir().version, "98.0.0");
  assert.ok(fs.existsSync(path.join(dir, "code", "98.0.0", "gateway", "server.js")));

  // A wrong checksum: refused, nothing changes.
  gh.state.publish("98.0.1", releaseTar("98.0.1"), { badSum: true });
  await assert.rejects(runner.checkForUpdate(), /Checksum mismatch/);
  assert.equal(runner.activeDir().version, "98.0.0");

  // A release that won't start: rolled back to 98.0.0 and marked bad.
  gh.state.publish("98.0.2", releaseTar("98.0.2", { broken: true }));
  assert.equal(await runner.checkForUpdate(), "rolled-back:98.0.2");
  assert.equal((await health()).version, "98.0.0");
  assert.deepEqual(runner.readState().bad, ["98.0.2"]);
  assert.equal(await runner.checkForUpdate(), "current", "a bad version isn't tried again");
});

test("runner: AUTO_UPDATE=off never checks", async (t) => {
  const { runner, gh } = await setupRunner(t, { AUTO_UPDATE: "off" });
  gh.state.publish("98.0.0", releaseTar("98.0.0"));
  assert.equal(await runner.checkForUpdate(), "off");
});

test("the gateway stops by itself when the runner that started it is gone", async () => {
  const { watchParent } = require("../gateway/server");
  const { spawn } = require("node:child_process");
  const p = spawn(process.execPath, ["-e", ""]);
  await new Promise((r) => p.on("exit", r));
  let stopped = false;
  watchParent(p.pid, () => (stopped = true), 50);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(stopped);
  let alive = false;
  const t = watchParent(process.pid, () => (alive = true), 50);
  await new Promise((r) => setTimeout(r, 200));
  clearInterval(t);
  assert.equal(alive, false);
  assert.equal(watchParent(undefined), null);
});

test("runner reads AUTO_UPDATE from the config folder's .env (the Windows gateway keeps it there)", async (t) => {
  const { spawn } = require("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "odg-runner-env-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, ".env"), "AUTO_UPDATE=off\r\n");
  fs.writeFileSync(path.join(dir, "gateway.config.json"), JSON.stringify({ apps: [] }));
  const env = { ...process.env };
  delete env.AUTO_UPDATE;
  const p = spawn(process.execPath, [path.join(__dirname, "..", "gateway", "runner.js"), dir], { env });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  t.after(() => p.kill());
  const until = Date.now() + 15000;
  while (!/automatic updates are off/.test(out) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  assert.match(out, /automatic updates are off/);
});

// ------------------------------------------------------------------ settings from the Dental Dashboard (issue #70)

const readJ = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const writeJ = (f, o) => fs.writeFileSync(f, JSON.stringify(o));
const waitFor = async (fn, ms = 15000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

test("Dashboard update.json: Update now, Roll back, the auto-update switch; version.json; the YAML wins", async (t) => {
  const { gh, runner, health, modulesDir } = await setupRunner(t, {}, { modules: true });
  const box = path.join(modulesDir, "gateway");
  const baked = require("../package.json").version;
  runner.start();
  await health();

  // Switch off in the Dashboard: the nightly check does nothing, "Update now" still works.
  writeJ(path.join(box, "update.json"), { autoUpdate: false, pin: null, request: null });
  gh.state.publish("98.0.0", releaseTar("98.0.0"));
  assert.equal(await runner.checkForUpdate(), "off");
  writeJ(path.join(box, "update.json"), { autoUpdate: false, pin: null, request: "update-now" });
  assert.equal(await runner.pollUpdateSettings(), "updated:98.0.0");
  assert.equal((await health()).version, "98.0.0");
  assert.equal(readJ(path.join(box, "update.json")).request, null, "the request is cleared");
  assert.equal(readJ(path.join(box, "update.json")).autoUpdate, false, "other settings are kept");
  let v = readJ(path.join(box, "version.json"));
  assert.equal(v.running, "98.0.0");
  assert.equal(v.result, "updated:98.0.0");
  assert.ok(v.lastCheck);

  // Roll back: the previous version runs, and the nightly check won't reinstall this one.
  writeJ(path.join(box, "update.json"), { autoUpdate: true, pin: null, request: "roll-back" });
  assert.equal(await runner.pollUpdateSettings(), "rolled-back:98.0.0");
  assert.equal((await health()).version, baked);
  v = readJ(path.join(box, "version.json"));
  assert.equal(v.running, baked);
  assert.equal(await runner.checkForUpdate(), "current");
  assert.equal(await runner.pollUpdateSettings(), "idle", "nothing to do once cleared");
});

test("Dashboard pin: installs exactly that release (older is fine) and stays on it; unpinning resumes", async (t) => {
  const { gh, runner, health, modulesDir } = await setupRunner(t, {}, { modules: true });
  const box = path.join(modulesDir, "gateway");
  runner.start();
  await health();
  gh.state.publish("0.0.1", releaseTar("0.0.1"));
  gh.state.publish("98.1.0", releaseTar("98.1.0")); // the latest
  writeJ(path.join(box, "update.json"), { autoUpdate: true, pin: "0.0.1", request: null });
  assert.equal(await runner.pollUpdateSettings(), "updated:0.0.1");
  assert.equal((await health()).version, "0.0.1", "older than the image's own version, because it's pinned");
  assert.equal(runner.readState().pinned, "0.0.1");
  assert.equal(await runner.pollUpdateSettings(), "idle", "the same pin isn't redone");
  writeJ(path.join(box, "update.json"), { autoUpdate: true, pin: null, request: null });
  assert.equal(await runner.pollUpdateSettings(), "idle");
  assert.equal(runner.readState().pinned, null);
  assert.equal(await runner.checkForUpdate(), "updated:98.1.0");
});

test("the YAML's AUTO_UPDATE=off wins over the Dashboard", async (t) => {
  const { gh, runner, modulesDir } = await setupRunner(t, { AUTO_UPDATE: "off" }, { modules: true });
  gh.state.publish("98.0.0", releaseTar("98.0.0"));
  writeJ(path.join(modulesDir, "gateway", "update.json"), { autoUpdate: true, pin: null, request: "update-now" });
  assert.match(await runner.pollUpdateSettings(), /off \(AUTO_UPDATE is off in the YAML\)/);
  assert.equal(runner.activeDir().version, require("../package.json").version);
});

test("Open Dental keys from the Dashboard: the gateway waits without them, takes them from the drop box, restarts and reports status", async (t) => {
  const { dir, runner, health, modulesDir, port } = await setupRunner(t, {}, { modules: true, keys: false });
  const box = path.join(modulesDir, "gateway");
  runner.start();
  await health(); // starts and waits, instead of exiting
  // Without keys every Open Dental call says so (503), with a plain message.
  const keys = fs.readFileSync(path.join(dir, "module-keys.txt"), "utf8").match(/^daysheet\s+(\S+)$/m)[1];
  let r = await fetch(`http://127.0.0.1:${port}/v1/od/providers`, { headers: { Authorization: `Bearer ${keys}` } });
  assert.equal(r.status, 503);
  assert.match((await r.json()).error.message, /Dental Dashboard/);

  const stopWatch = runner.watchDashboard({ pollMs: 100 });
  t.after(() => stopWatch && stopWatch());
  assert.ok(await waitFor(() => fs.existsSync(path.join(box, "status.json")) && readJ(path.join(box, "status.json")).opendental === "not-set"));

  const devKey = "DevKey1234567890abcd";
  const custKey = "CustKey0987654321wxyz";
  fs.writeFileSync(path.join(box, "inbox", "opendental.env"), `OD_DEVELOPER_KEY=${devKey}\r\nOD_CUSTOMER_KEY=${custKey}\r\n`, { mode: 0o600 });
  assert.ok(await waitFor(() => !fs.existsSync(path.join(box, "inbox", "opendental.env"))), "the drop file is deleted");
  assert.ok(await waitFor(() => readJ(path.join(box, "status.json")).opendental === "unreachable"), "tested with the new keys (this fake Open Dental isn't there)");
  const env = fs.readFileSync(path.join(dir, ".env"), "utf8");
  assert.match(env, new RegExp(`^OD_DEVELOPER_KEY=${devKey}$`, "m"));
  assert.match(env, new RegExp(`^OD_CUSTOMER_KEY=${custKey}$`, "m"));
  assert.match(env, /^OD_BASE_URL=http:\/\/127\.0\.0\.1:9\/api\/v1$/m, "other settings are kept");
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, ".env")).mode & 0o077, 0);
  const st = readJ(path.join(box, "status.json"));
  assert.deepEqual(Object.keys(st).sort(), ["keysSetAt", "opendental", "stage", "testedAt", "version"]);
  assert.equal(st.stage, "design");
  assert.ok(st.keysSetAt);
  for (const f of fs.readdirSync(box).filter((n) => n.endsWith(".json"))) {
    const text = fs.readFileSync(path.join(box, f), "utf8");
    assert.ok(!text.includes(devKey) && !text.includes(custKey), `${f} holds no key`);
  }
  // The gateway was restarted with the keys: Open Dental calls now try Open Dental (502, not 503).
  assert.ok(
    await waitFor(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${port}/v1/od/providers`, { headers: { Authorization: `Bearer ${keys}` } })).status === 502;
      } catch {
        return false;
      }
    })
  );
  // "Test connection": test-now is answered and deleted.
  const before = readJ(path.join(box, "status.json")).testedAt;
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(path.join(box, "inbox", "test-now"), "");
  assert.ok(await waitFor(() => !fs.existsSync(path.join(box, "inbox", "test-now")) && readJ(path.join(box, "status.json")).testedAt !== before));
});

test("#124: a module the image doesn't know gets its key from the self-updated code, no new image needed; Status names what's still missing", async (t) => {
  const { dir, gh, runner, health, modulesDir, port } = await setupRunner(t, {}, { modules: true });
  const box = path.join(modulesDir, "gateway");
  fs.writeFileSync(path.join(modulesDir, "enabled.json"), JSON.stringify({ daysheet: true, newmod: true, nosuch: true }));
  runner.start();
  await health();
  const stopWatch = runner.watchDashboard({ pollMs: 100 });
  t.after(() => stopWatch && stopWatch());
  const apps = () => JSON.parse(fs.readFileSync(path.join(dir, "gateway.config.json"), "utf8")).apps.map((a) => a.name);
  // The image's own code doesn't know newmod: skipped, and Status says so.
  assert.ok(await waitFor(() => fs.existsSync(path.join(box, "status.json")) && (readJ(path.join(box, "status.json")).moduleKeysSkipped || []).includes("newmod")));
  assert.ok(!apps().includes("newmod"));
  // The nightly update brings code that knows it: the key is handed out without a new image.
  gh.state.publish("98.1.0", releaseTar("98.1.0", { newModule: "newmod" }));
  assert.equal(await runner.checkForUpdate(), "updated:98.1.0");
  assert.equal((await health()).version, "98.1.0");
  assert.ok(await waitFor(() => apps().includes("newmod"), 45000), "newmod got its key from the 98.1.0 code");
  assert.ok(fs.existsSync(path.join(modulesDir, "newmod", "module.env")));
  assert.ok(await waitFor(() => JSON.stringify(readJ(path.join(box, "status.json")).moduleKeysSkipped) === JSON.stringify(["nosuch"]), 45000), "only the unknown one is left");
  // Stopping the runner stops its Settings watcher too: nothing starts the gateway again.
  await runner.stop();
  fs.writeFileSync(path.join(modulesDir, "enabled.json"), JSON.stringify({ daysheet: true, newmod: false, nosuch: true }));
  await new Promise((r) => setTimeout(r, 1500));
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`), "the gateway stays stopped");
});

test("address only (#145): the demo Open Dental works with no keys; a real one says keys not set", async (t) => {
  const { startFakeOD } = require("./fake-od");
  for (const demo of [true, false]) {
    const od = await startFakeOD({ demo });
    t.after(() => od.close());
    const { dir, runner, health, port } = await setupRunner(t, {}, { keys: false, baseUrl: od.url });
    runner.start();
    await health();
    const key = fs.readFileSync(path.join(dir, "module-keys.txt"), "utf8").match(/^daysheet\s+(\S+)$/m)[1];
    const r = await fetch(`http://127.0.0.1:${port}/v1/od/providers`, { headers: { Authorization: `Bearer ${key}` } });
    let h = await health();
    for (let i = 0; i < 50 && h.opendental === "not-set" && demo; i++) {
      await new Promise((res) => setTimeout(res, 100));
      h = await health();
    }
    if (demo) {
      assert.equal(r.status, 200);
      assert.deepEqual([h.opendental, h.stage, h.fake], ["demo", "design", true]);
      assert.ok(od.requests.every((q) => q.auth === "ODFHIR tdc-demo-only/tdc-demo-only"));
    } else {
      assert.equal(r.status, 503);
      assert.match((await r.json()).error.message, /isn't the demo Open Dental/);
      assert.equal(h.opendental, "not-set");
    }
    runner.stop();
  }
});


test("runner: when GitHub's API is rate-limited (403), the update still comes, from the release page and its links", async (t) => {
  const { gh, runner, health } = await setupRunner(t);
  runner.start();
  await health();
  gh.state.publish("98.1.0", releaseTar("98.1.0"));
  gh.state.rateLimited = true;
  assert.equal(await runner.checkForUpdate(), "updated:98.1.0");
  assert.equal((await health()).version, "98.1.0");
});
