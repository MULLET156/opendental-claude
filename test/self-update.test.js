"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { tar } = require("../gateway/tar");
const { createSelfUpdater, ASSET } = require("../extension/server/self-update");
const { startFakeOD } = require("./fake-od");

const ROOT = path.join(__dirname, "..");
/** A pid that is certainly not running: a child that has already exited. */
function deadPid() {
  const r = require("node:child_process").spawnSync(process.execPath, ["-e", "0"]);
  return r.pid;
}
const BAKED = path.join(ROOT, "extension", "server");
const CORE = ["odclient.js", "reports.js", "tools.js", "clinical-tools.js", "lab-tools.js", "medication-tools.js", "insurance-tools.js", "appointment-plan.js", "mcp-stdio.js", "update-check.js"];

/** A connector download for version v; mainJs replaces main.js (e.g. a broken one). */
function connectorTgz(v, mainJs) {
  const entries = [
    { name: "version.json", data: Buffer.from(JSON.stringify({ version: v })) },
    { name: "server/main.js", data: mainJs ? Buffer.from(mainJs) : fs.readFileSync(path.join(BAKED, "main.js")) },
    ...CORE.map((f) => ({ name: `server/core/${f}`, data: fs.readFileSync(path.join(ROOT, "core", f)) })),
  ];
  return zlib.gzipSync(tar(entries));
}

/** Fake GitHub: one latest release with the connector download and SHA256SUMS. */
async function fakeGitHub({ version, tgz, prerelease = false, badSum = false, rateLimited = false }) {
  const sum = badSum ? "0".repeat(64) : crypto.createHash("sha256").update(tgz).digest("hex");
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(req.url);
    const base = `http://127.0.0.1:${srv.address().port}`;
    // The release page and its download links (github.com), used when the API is rate-limited.
    const web = "/MULLET156/opendental-claude/releases";
    if (req.url === `${web}/latest`) {
      res.statusCode = 302;
      res.setHeader("location", `${web}/tag/v${version}`);
      return res.end();
    }
    if (req.url === `${web}/tag/v${version}`) return res.end("<html>release</html>");
    if (req.url === `${web}/download/v${version}/${ASSET(version)}`) return res.end(tgz);
    if (req.url === `${web}/download/v${version}/SHA256SUMS`) return res.end(`${sum}  ${ASSET(version)}\n`);
    if (rateLimited && req.url.startsWith("/repos/")) {
      res.statusCode = 403;
      return res.end(JSON.stringify({ message: "API rate limit exceeded" }));
    }
    if (req.url.endsWith("/releases/latest")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ tag_name: `v${version}`, prerelease, draft: false, assets: [
        { name: ASSET(version), browser_download_url: `${base}/dl/tgz` },
        { name: "SHA256SUMS", browser_download_url: `${base}/dl/sums` },
      ] }));
    }
    if (req.url === "/dl/tgz") return res.end(tgz);
    if (req.url === "/dl/sums") return res.end(`${sum}  ${ASSET(version)}\n`);
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { api: `http://127.0.0.1:${srv.address().port}`, hits, close: () => new Promise((r) => srv.close(r)) };
}

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "odself-"));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

test("self-update: downloads a newer release, uses it next start, confirms it", async (t) => {
  const dir = tmpDir(t);
  const gh = await fakeGitHub({ version: "9.9.9", tgz: connectorTgz("9.9.9") });
  t.after(gh.close);
  const u = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: gh.api });
  assert.equal(u.choose().version, "0.1.0");
  const s = await u.check();
  assert.equal(s.next, "9.9.9");
  assert.match(s.last_result, /9\.9\.9 downloaded/);
  assert.equal(fs.readFileSync(path.join(dir, "9.9.9", "server", "main.js"), "utf8"), fs.readFileSync(path.join(BAKED, "main.js"), "utf8"));

  // Next start: the new one, on trial until it has stayed up.
  const u2 = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: gh.api });
  const pick = u2.choose();
  assert.equal(pick.version, "9.9.9");
  assert.equal(pick.dir, path.join(dir, "9.9.9", "server"));
  assert.equal(u2.readState().trying, "9.9.9");
  u2.confirm();
  assert.equal(u2.readState().current, "9.9.9");
  assert.equal(u2.readState().trying, null);
  const st = await u2.check();
  assert.equal(st.last_result, "up to date (GitHub's latest is 9.9.9; this computer has 9.9.9)", "says what it compared");
  assert.equal(st.latest_on_github, "9.9.9");
  assert.equal(st.current_update, "9.9.9");
  assert.equal(st.state_problem, undefined);
});

test("self-update: refuses a bad checksum, a test build, and a version that fails its test start", async (t) => {
  for (const [name, opts, want] of [
    ["checksum", { version: "9.9.9", tgz: connectorTgz("9.9.9"), badSum: true }, /checksum mismatch/],
    ["prerelease", { version: "9.9.9", tgz: connectorTgz("9.9.9"), prerelease: true }, /up to date/],
    ["selftest", { version: "9.9.9", tgz: connectorTgz("9.9.9", "throw new Error('broken on purpose')") }, /failed its test start: [\s\S]*broken on purpose/],
    ["selftest exports", { version: "9.9.9", tgz: connectorTgz("9.9.9", "module.exports = {};") }, /failed its test start/],
    ["wrong version inside", { version: "9.9.9", tgz: connectorTgz("9.9.8") }, /doesn't match/],
  ]) {
    const dir = tmpDir(t);
    const gh = await fakeGitHub(opts);
    const u = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: gh.api });
    const s = await u.check();
    await gh.close();
    assert.match(s.last_result, want, name);
    assert.equal(s.next, undefined, name);
    assert.equal(u.choose().version, "0.1.0", name);
    assert.ok(!fs.existsSync(path.join(dir, "9.9.9")), name);
  }
});

test("self-update: when a separate test start can't run (inside Claude desktop), the new code is checked in-process", async (t) => {
  const dir = tmpDir(t);
  const gh = await fakeGitHub({ version: "9.9.9", tgz: connectorTgz("9.9.9") });
  t.after(gh.close);
  // nodeBin that isn't Node (like Claude desktop's own program): exits 1 with no output.
  const u = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: gh.api, nodeBin: process.platform === "win32" ? "cmd.exe" : "/bin/false" });
  const s = await u.check();
  assert.equal(s.next, "9.9.9", s.last_result);
  // A missing program counts the same.
  const dir2 = tmpDir(t);
  const u2 = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir2, api: gh.api, nodeBin: path.join(dir2, "no-such-program") });
  assert.equal((await u2.check()).next, "9.9.9");
});

test("self-update: a new version whose starts die unconfirmed three times is dropped; failed() goes back", (t) => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, "9.9.9", "server"), { recursive: true });
  fs.writeFileSync(path.join(dir, "9.9.9", "version.json"), JSON.stringify({ version: "9.9.9" }));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ staged: "9.9.9" }));
  const mk = () => createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: "http://127.0.0.1:9" });
  // Each start records this process; make it look like that copy then died unconfirmed.
  const died = () => {
    const s = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    s.tryPids = s.tryPids.map((p) => ({ ...p, pid: deadPid() }));
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(s));
  };
  assert.equal(mk().choose().version, "9.9.9"); // try 1
  died();
  assert.equal(mk().choose().version, "9.9.9"); // try 2
  died();
  assert.equal(mk().choose().version, "9.9.9"); // try 3
  died();
  const u = mk();
  assert.equal(u.choose().version, "0.1.0");
  assert.deepEqual(u.readState().bad, ["9.9.9"]);
  assert.equal(u.status().last_result, "rolled back");

  // A current version that won't even load: failed() marks it and picks the installed one.
  const dir2 = tmpDir(t);
  fs.mkdirSync(path.join(dir2, "8.0.0", "server"), { recursive: true });
  fs.writeFileSync(path.join(dir2, "8.0.0", "version.json"), JSON.stringify({ version: "8.0.0" }));
  fs.writeFileSync(path.join(dir2, "state.json"), JSON.stringify({ current: "8.0.0" }));
  const u2 = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir2 });
  assert.equal(u2.choose().version, "8.0.0");
  const back = u2.failed("8.0.0", "boom");
  assert.equal(back.version, "0.1.0");
  assert.equal(back.dir, BAKED);
  assert.deepEqual(u2.readState().bad, ["8.0.0"]);
});

test("self-update: never downgrades below the installed version", (t) => {
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, "0.0.5", "server"), { recursive: true });
  fs.writeFileSync(path.join(dir, "0.0.5", "version.json"), JSON.stringify({ version: "0.0.5" }));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ current: "0.0.5" }));
  const u = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir });
  assert.equal(u.choose().version, "0.1.0");
});

test("launcher runs the downloaded version and shows it in the connection check", async (t) => {
  const dir = tmpDir(t);
  // A downloaded 99.0.0 whose code is the current main.js and core.
  const { untar } = require("../gateway/tar");
  for (const f of untar(zlib.gunzipSync(connectorTgz("99.0.0")))) {
    fs.mkdirSync(path.dirname(path.join(dir, "99.0.0", f.name)), { recursive: true });
    fs.writeFileSync(path.join(dir, "99.0.0", f.name), f.data);
  }
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ staged: "99.0.0" }));
  const gh = await fakeGitHub({ version: "99.0.0", tgz: connectorTgz("99.0.0") });
  t.after(gh.close);
  const od = await startFakeOD();
  t.after(() => od.close());

  const p = spawn(process.execPath, [path.join(BAKED, "index.js")], {
    env: { ...process.env, OD_BASE_URL: od.url, OD_DEVELOPER_KEY: "dev1", OD_CUSTOMER_KEY: "cust1", OD_UPDATE_DIR: dir, OD_UPDATE_API: gh.api, OD_AUTO_UPDATE: "true" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(() => p.kill());
  const replies = [];
  let buf = "";
  const got = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), 15000);
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        replies.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
        if (replies.length === 2) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
  });
  for (const m of [
    { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
    { id: 2, method: "tools/call", params: { name: "od_connection_check", arguments: {} } },
  ]) p.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  await got;
  assert.equal(replies[0].result.serverInfo.version, "99.0.0");
  const check = JSON.parse(replies[1].result.content[0].text);
  assert.equal(check.connector.running, "99.0.0");
  assert.equal(check.connector.updates_itself, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).trying, "99.0.0");
});

test("a damaged update state is reported in the status, not silently ignored", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { createSelfUpdater } = require("../extension/server/self-update");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-bad-"));
  fs.writeFileSync(path.join(dir, "state.json"), "{ not json");
  const u = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: dir, updateDir: dir, fetch: async () => ({ ok: false, status: 500 }) });
  u.readState();
  assert.match(u.status().state_problem, /couldn't read the update state/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a saved version this computer can't run is forgotten, so the check still finds the update (Ryan's computer, 2026-12-02)", async (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { createSelfUpdater } = require("../extension/server/self-update");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "su-stale-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // "current" 0.36.0 is saved, but its folder is gone; the installed copy is 0.33.0.
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ current: "0.36.0", staged: "0.35.0", bad: [] }));
  const rel = { tag_name: "v0.36.5", prerelease: false, draft: false, assets: [] };
  const fetch = async () => ({ ok: true, json: async () => rel });
  const u = createSelfUpdater({ installedVersion: "0.33.0", bakedDir: dir, updateDir: dir, fetchImpl: fetch });
  // Before choose() runs, the check must not count the missing 0.36.0.
  const st = await u.check();
  assert.match(st.last_result, /v0\.36\.5 has no connector download yet/, "it tried to get 0.36.5 instead of saying up to date");
  const pick = u.choose();
  assert.equal(pick.version, "0.33.0", "runs the installed copy");
  const s = u.readState();
  assert.equal(s.current, null, "stale current forgotten");
  assert.equal(s.staged, null, "stale staged forgotten");
});

test("self-update: copies still running at the same time don't count as failed starts", (t) => {
  // Claude Desktop starts several copies at once (Ryan's computer, 2026-12-10).
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, "9.9.9", "server"), { recursive: true });
  fs.writeFileSync(path.join(dir, "9.9.9", "version.json"), JSON.stringify({ version: "9.9.9" }));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ staged: "9.9.9" }));
  const mk = () => createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: "http://127.0.0.1:9" });
  for (let i = 0; i < 5; i++) assert.equal(mk().choose().version, "9.9.9");
  const u = mk();
  assert.equal(u.choose().version, "9.9.9");
  assert.deepEqual(u.readState().bad, []);
  u.confirm();
  const s = u.readState();
  assert.equal(s.current, "9.9.9");
  assert.equal(s.trying, null);
  assert.deepEqual(s.tryPids, []);
});

test("connector confirms a new version once Claude has its tool list", async () => {
  const { confirmOnHandshake } = require("../extension/server/main");
  let confirmed = 0;
  const h = confirmOnHandshake(async (m) => ({ id: m.id, result: { ok: true } }), { confirm: () => confirmed++ });
  await h({ id: 1, method: "initialize" });
  assert.equal(confirmed, 0);
  await h({ id: 2, method: "tools/list" });
  await h({ id: 3, method: "tools/list" });
  assert.equal(confirmed, 1);
  // No updater (or an old one without confirm): the handler is used as is.
  const plain = async () => ({});
  assert.equal(confirmOnHandshake(plain, null), plain);
});


test("self-update: when GitHub's API is rate-limited (403), reads the version from the release page and downloads from its links", async (t) => {
  const dir = tmpDir(t);
  const gh = await fakeGitHub({ version: "9.9.9", tgz: connectorTgz("9.9.9"), rateLimited: true });
  t.after(gh.close);
  const u = createSelfUpdater({ installedVersion: "0.1.0", bakedDir: BAKED, updateDir: dir, api: gh.api, web: gh.api });
  const s = await u.check();
  assert.equal(s.next, "9.9.9");
  assert.match(s.last_result, /9\.9\.9 downloaded/);
  assert.ok(gh.hits.includes("/MULLET156/opendental-claude/releases/download/v9.9.9/SHA256SUMS"));
});
