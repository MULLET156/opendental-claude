#!/usr/bin/env node
"use strict";
/**
 * Runs the gateway and keeps it up to date (used by the TrueNAS / Docker image).
 *
 *   node gateway/runner.js /config
 *
 * /config holds gateway.config.json, .env and logs/. The runner starts
 * gateway/server.js, restarts it if it stops, and once a day (UPDATE_HOUR, local
 * time) checks GitHub for a newer REGULAR release (never test builds). A new
 * version is downloaded into /config/code/<version>, checked against the
 * release's SHA256SUMS, must pass `cli.js check` on this config, and must answer
 * /health within a minute of starting; otherwise the runner goes back to the
 * version that was working and won't try that version again.
 *
 * Used by the Docker image (TrueNAS) and by the Windows gateway (its startup task runs
 * `node\node.exe app\gateway\runner.js data`).
 *
 * From the Dental Dashboard (TDC-Office-Plan CONTRACT §8, §10; issue #70), when the
 * shared folder /module-settings (TDC_MODULE_SETTINGS_DIR) exists:
 *   /module-settings/gateway/update.json   { autoUpdate, pin, request: null | "update-now" | "roll-back" }
 *   /module-settings/gateway/version.json  written here: { running, previous, lastCheck, result }
 *   Open Dental keys, status.json and test-now: see control.js.
 * AUTO_UPDATE set in the YAML (environment) wins over update.json.
 *
 * Settings (environment, or the config folder's .env):
 *   AUTO_UPDATE   on (default) or off
 *   UPDATE_HOUR   0-23, default 3 (3 am)
 *   UPDATE_REPO   default MULLET156/opendental-claude
 *   UPDATE_API    default https://api.github.com (tests point this elsewhere)
 *   UPDATE_WEB    default https://github.com: release pages, when the API is rate-limited
 */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { untar, safeName } = require("./tar");

const BAKED = path.resolve(__dirname, "..");

function log(msg) {
  console.log(`[runner ${new Date().toISOString()}] ${msg}`);
}

/** 1 if a > b, -1 if a < b, 0 if equal (x.y.z; anything else counts as older). */
function compareVersions(a, b) {
  const p = (v) => (/^\d+\.\d+\.\d+$/.test(String(v)) ? String(v).split(".").map(Number) : [-1, -1, -1]);
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

const versionOf = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version;
  } catch {
    return null;
  }
};

function createRunner({
  configDir,
  env = process.env,
  fetchImpl = globalThis.fetch,
  nodeBin = process.execPath,
  startupMs = 60000,
  quiet = false,
  // The shared settings folder (CONTRACT §8, §10; renamed from /modules on 2026-11-30).
  modulesDir = env.TDC_MODULE_SETTINGS_DIR || env.TDC_MODULES_DIR || "/module-settings",
  yamlAutoUpdate = env.AUTO_UPDATE, // as set in the YAML/environment, before update.json
  now = () => new Date(),
} = {}) {
  const say = quiet ? () => {} : log;
  const codeDir = path.join(configDir, "code");
  const stateFile = path.join(codeDir, "state.json");
  const configFile = path.join(configDir, "gateway.config.json");
  const repo = env.UPDATE_REPO || "MULLET156/opendental-claude";
  const api = (env.UPDATE_API || "https://api.github.com").replace(/\/+$/, "");
  const web = (env.UPDATE_WEB || "https://github.com").replace(/\/+$/, "");

  const readState = () => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch {
      return { current: null, previous: null, bad: [] };
    }
  };
  const writeState = (s) => {
    fs.mkdirSync(codeDir, { recursive: true });
    fs.writeFileSync(stateFile + ".tmp", JSON.stringify(s, null, 2));
    fs.renameSync(stateFile + ".tmp", stateFile);
  };

  /** The folder to run: a downloaded version if it's newer than the image's own (or pinned), else the image's. */
  function activeDir() {
    const s = readState();
    const baked = versionOf(BAKED);
    if (s.current) {
      const dir = path.join(codeDir, s.current);
      if (versionOf(dir) === s.current && (compareVersions(s.current, baked) > 0 || s.pinned === s.current)) return { dir, version: s.current };
    }
    return { dir: BAKED, version: baked };
  }

  /**
   * Newest regular release, if it's newer than what's running and not marked bad; or, with
   * pin, exactly that release (older is fine), unless it's what's running.
   */
  async function findUpdate(running, { pin = null } = {}) {
    const where = pin ? `releases/tags/v${pin}` : "releases/latest";
    const res = await fetchImpl(`${api}/repos/${repo}/${where}`, { headers: { Accept: "application/vnd.github+json", "User-Agent": "opendental-gateway-runner" }, signal: AbortSignal.timeout(30000) });
    let rel;
    if (res.ok) rel = await res.json();
    else if (res.status === 403 || res.status === 429) {
      // Rate-limited (60 API calls an hour per internet address, shared by the office): read the
      // version from the release page instead, and download from its usual links.
      const page = await fetchImpl(`${web}/${repo}/${pin ? `releases/tag/v${pin}` : "releases/latest"}`, { headers: { "User-Agent": "opendental-gateway-runner" }, redirect: "follow", signal: AbortSignal.timeout(30000) });
      const m = page.ok && String(page.url || "").match(/\/releases\/tag\/v?(\d+\.\d+\.\d+)\/?$/);
      if (!m) throw new Error(pin ? `GitHub has no release v${pin} (${res.status})` : `GitHub answered ${res.status} for the latest release (and the release page didn't say the version)`);
      const dl = (n) => ({ name: n, browser_download_url: `${web}/${repo}/releases/download/v${m[1]}/${n}` });
      rel = { tag_name: `v${m[1]}`, prerelease: false, draft: false, assets: [dl(`opendental-gateway-${m[1]}.tar.gz`), dl("SHA256SUMS")] };
    } else throw new Error(pin ? `GitHub has no release v${pin} (${res.status})` : `GitHub answered ${res.status} for the latest release`);
    if (rel.prerelease || rel.draft) return pin ? Promise.reject(new Error(`v${pin} is a test build; only regular releases can be pinned`)) : null;
    const version = String(rel.tag_name || "").replace(/^v/, "");
    if (pin ? version === running : compareVersions(version, running) <= 0) return null;
    if (!pin && (readState().bad || []).includes(version)) return null;
    const asset = (n) => (rel.assets || []).find((a) => a.name === n);
    const tarAsset = asset(`opendental-gateway-${version}.tar.gz`);
    const sums = asset("SHA256SUMS");
    if (!tarAsset || !sums) throw new Error(`Release v${version} has no gateway download or SHA256SUMS`);
    return { version, tarUrl: tarAsset.browser_download_url, sumsUrl: sums.browser_download_url, tarName: tarAsset.name };
  }

  async function download(url) {
    const res = await fetchImpl(url, { headers: { "User-Agent": "opendental-gateway-runner" }, signal: AbortSignal.timeout(120000) });
    if (!res.ok) throw new Error(`Download failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }

  /** Download, verify and unpack a release; check it against this config. Returns the folder. */
  async function install(update) {
    const [tgz, sums] = await Promise.all([download(update.tarUrl), download(update.sumsUrl)]);
    const want = String(sums)
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/))
      .find((p) => p[1] === update.tarName || p[1] === `*${update.tarName}`);
    const got = crypto.createHash("sha256").update(tgz).digest("hex");
    if (!want || want[0].toLowerCase() !== got) throw new Error(`Checksum mismatch for ${update.tarName}`);
    const dest = path.join(codeDir, update.version);
    const tmp = dest + ".tmp";
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const f of untar(zlib.gunzipSync(tgz))) {
      const rel = safeName(f.name);
      if (!rel) throw new Error(`Unsafe file name in download: ${f.name}`);
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), f.data);
    }
    if (versionOf(tmp) !== update.version) throw new Error("The download's version doesn't match the release");
    const check = spawnSync(nodeBin, [path.join(tmp, "gateway", "cli.js"), "check", configFile], { encoding: "utf8", timeout: 30000 });
    if (check.status !== 0) throw new Error(`v${update.version} doesn't accept this config: ${(check.stderr || check.stdout).trim()}`);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(tmp, dest);
    return dest;
  }

  let child = null;
  let stopping = false;
  let probing = null;

  function healthUrl() {
    try {
      const cfg = JSON.parse(fs.readFileSync(configFile, "utf8"));
      const host = !cfg.listen || !cfg.listen.host || cfg.listen.host === "0.0.0.0" ? "127.0.0.1" : cfg.listen.host;
      return `${cfg.tls ? "https" : "http"}://${host.includes(":") ? `[${host}]` : host}:${(cfg.listen && cfg.listen.port) || 8787}/health`;
    } catch {
      return "http://127.0.0.1:8787/health";
    }
  }

  /**
   * The module-key code from the version that runs (#124): a downloaded (self-updated) version
   * has the newest module-id -> preset map, so a new module gets its key with the nightly code
   * update, not only after someone pulls a newer image. Falls back to the image's own.
   */
  function moduleKeys() {
    const { dir } = activeDir();
    if (dir !== BAKED) {
      try {
        return require(path.join(dir, "gateway", "module-keys.js"));
      } catch (e) {
        say(`module keys: using the image's own (${e.message})`);
      }
    }
    return require("./module-keys");
  }

  function start() {
    // Never a second gateway while one runs: the second couldn't get the port, would exit at
    // once and could get a good version marked bad (#124 follow-up).
    if (child && child.proc.exitCode === null) return child.proc;
    if (hasBox()) moduleKeys().ensureConfig(configDir, { stage: env.TDC_STAGE || env.GATEWAY_STAGE || "live", log: say });
    const { dir, version } = activeDir();
    say(`starting gateway v${version}${dir === BAKED ? "" : " (downloaded)"}`);
    const started = Date.now();
    // GATEWAY_PARENT_PID: the gateway stops by itself if the runner goes away, so a leftover
    // gateway can never hold the port (and get a good version marked bad).
    const c = spawn(nodeBin, [path.join(dir, "gateway", "server.js"), configFile], {
      env: { ...env, GATEWAY_PARENT_PID: String(process.pid) },
      stdio: quiet ? "ignore" : "inherit",
      windowsHide: true,
    });
    child = { proc: c, version, started };
    c.on("exit", (code, signal) => {
      if (stopping || !child || child.proc !== c) return;
      const quick = Date.now() - started < startupMs;
      say(`gateway v${version} stopped (${signal || code})`);
      if (quick && rollBack(version)) return start();
      setTimeout(() => !stopping && start(), quick ? 10000 : 1000);
    });
    return c;
  }

  /** Mark a version bad and go back to the previous one. True if it switched. */
  function rollBack(version) {
    const s = readState();
    if (s.current !== version) return false;
    say(`v${version} didn't start properly; going back to ${s.previous ? `v${s.previous}` : "the built-in version"}`);
    writeState({ current: s.previous, previous: null, bad: [...new Set([...(s.bad || []), version])] });
    return true;
  }

  /** True once /health answers with this version (not an older one we fell back to). */
  async function waitHealthy(ms, version) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      try {
        const res = await fetchImpl(healthUrl(), { signal: AbortSignal.timeout(3000) });
        if (res.ok && (await res.json()).version === version) return true;
      } catch {}
      await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  }

  function stopChild() {
    return new Promise((resolve) => {
      if (!child || child.proc.exitCode !== null) return resolve();
      const c = child.proc;
      child = null;
      c.once("exit", resolve);
      c.kill("SIGTERM");
      setTimeout(() => c.exitCode === null && c.kill("SIGKILL"), 10000);
    });
  }

  // ---- settings from the Dashboard (update.json); the YAML's AUTO_UPDATE wins
  const box = path.join(modulesDir, "gateway");
  const updateFile = path.join(box, "update.json");
  const versionFile = path.join(box, "version.json");
  const hasBox = () => fs.existsSync(modulesDir);
  const yamlOff = () => yamlAutoUpdate !== undefined && String(yamlAutoUpdate).toLowerCase() === "off";
  const yamlSet = () => yamlAutoUpdate !== undefined && String(yamlAutoUpdate).trim() !== "";
  function readUpdateSettings() {
    try {
      const u = JSON.parse(fs.readFileSync(updateFile, "utf8"));
      return {
        autoUpdate: u.autoUpdate !== false,
        pin: typeof u.pin === "string" && /^\d+\.\d+\.\d+$/.test(u.pin.replace(/^v/, "")) ? u.pin.replace(/^v/, "") : null,
        request: u.request === "update-now" || u.request === "roll-back" ? u.request : null,
        raw: u,
      };
    } catch {
      return { autoUpdate: true, pin: null, request: null, raw: null };
    }
  }
  /** Is the nightly check on? YAML first, then the Dashboard's switch. */
  function autoUpdateOn() {
    if (yamlSet()) return !yamlOff();
    return !hasBox() || readUpdateSettings().autoUpdate;
  }
  let lastCheck = null;
  let lastResult = null;
  function writeVersion(result) {
    if (result !== undefined) lastResult = result;
    if (!hasBox()) return;
    const s = readState();
    try {
      fs.mkdirSync(box, { recursive: true });
      fs.writeFileSync(versionFile + ".tmp", JSON.stringify({ running: (child && child.version) || activeDir().version, previous: s.previous || null, lastCheck, result: lastResult }, null, 2) + "\n");
      fs.renameSync(versionFile + ".tmp", versionFile);
    } catch (e) {
      say(`couldn't write version.json: ${e.message}`);
    }
  }

  let updating = null;
  /** One update check: install, switch, confirm health, or roll back. Returns what happened. */
  function checkForUpdate(opts = {}) {
    if (updating) return updating;
    updating = doUpdate(opts).finally(() => (updating = null));
    return updating;
  }
  async function doUpdate({ manual = false, pin = null } = {}) {
    if (yamlOff()) return manual || pin ? "off (AUTO_UPDATE is off in the YAML)" : "off";
    if (!manual && !pin && !autoUpdateOn()) return "off";
    const running = activeDir().version;
    lastCheck = now().toISOString();
    const update = await findUpdate(running, { pin });
    if (!update) {
      if (pin) {
        const st = readState();
        if (st.pinned !== pin && st.current === pin) writeState({ ...st, pinned: pin });
      }
      writeVersion("current");
      return "current";
    }
    say(`installing v${update.version} (running v${running})${pin ? " (pinned in the Dashboard)" : ""}`);
    await install(update);
    const s = readState();
    writeState({ current: update.version, previous: s.current, bad: s.bad || [], pinned: pin || null });
    await relaunch();
    probing = waitHealthy(startupMs, update.version);
    const ok = await probing;
    probing = null;
    if (ok) {
      say(`v${update.version} is running`);
      writeVersion(`updated:${update.version}`);
      // Keep only the running and the previous downloads.
      const keep = new Set([update.version, s.current].filter(Boolean));
      for (const d of fs.readdirSync(codeDir)) if (/^\d+\.\d+\.\d+(\.tmp)?$/.test(d) && !keep.has(d)) fs.rmSync(path.join(codeDir, d), { recursive: true, force: true });
      return `updated:${update.version}`;
    }
    rollBack(update.version);
    await relaunch();
    writeVersion(`rolled-back:${update.version}`);
    return `rolled-back:${update.version}`;
  }

  /** "Roll back" from the Dashboard: go to the previous version and don't reinstall this one. */
  async function rollBackNow() {
    const s = readState();
    const from = activeDir().version;
    if (!s.current) return "nothing to roll back to";
    writeState({ current: s.previous || null, previous: null, bad: [...new Set([...(s.bad || []), s.current])], pinned: null });
    say(`rolling back from v${from} (asked in the Dashboard)`);
    await relaunch();
    const to = activeDir().version;
    const ok = await waitHealthy(startupMs, to);
    const r = ok ? `rolled-back:${from}` : `roll-back to v${to} didn't answer /health`;
    writeVersion(r);
    return r;
  }

  /** Restart the gateway (new Open Dental keys). */
  /**
   * Stop the gateway and start it again (on the version activeDir() now names), one at a time:
   * an update and a key change at the same moment must not start two gateways.
   */
  let relaunching = Promise.resolve();
  function relaunch() {
    relaunching = relaunching.then(async () => {
      if (stopping) return; // stopped: nothing may start the gateway again
      await stopChild();
      if (!stopping) start();
    });
    return relaunching;
  }

  async function restart() {
    await relaunch();
  }

  /** One pass over update.json: act on a request (and clear it) or a pin. */
  let lastPin = null;
  async function pollUpdateSettings() {
    if (!hasBox()) return "no-box";
    const u = readUpdateSettings();
    let result = null;
    if (u.request) {
      try {
        if (u.raw) {
          fs.writeFileSync(updateFile + ".tmp", JSON.stringify({ ...u.raw, request: null }, null, 2) + "\n");
          fs.renameSync(updateFile + ".tmp", updateFile);
        }
      } catch (e) {
        say(`couldn't clear the request in update.json: ${e.message}`);
      }
      try {
        result = u.request === "roll-back" ? (yamlOff() ? "off (AUTO_UPDATE is off in the YAML)" : await rollBackNow()) : await checkForUpdate({ manual: true, pin: u.pin });
      } catch (e) {
        result = `failed: ${e.message}`;
      }
      say(`${u.request} (Dashboard): ${result}`);
      writeVersion(result);
      return result;
    }
    if (u.pin && u.pin !== lastPin && !yamlOff()) {
      lastPin = u.pin;
      try {
        result = await checkForUpdate({ pin: u.pin });
      } catch (e) {
        result = `failed: ${e.message}`;
      }
      say(`pin v${u.pin} (Dashboard): ${result}`);
      writeVersion(result);
      return result;
    }
    if (!u.pin && lastPin) {
      lastPin = null;
      const st = readState();
      if (st.pinned) writeState({ ...st, pinned: null });
    }
    return "idle";
  }

  let timer = null;
  let lastDay = null;
  function schedule() {
    const hour = Math.min(23, Math.max(0, Number(env.UPDATE_HOUR ?? 3) || 0));
    timer = setInterval(() => {
      const d = new Date();
      const day = d.toDateString();
      if (d.getHours() === hour && lastDay !== day) {
        lastDay = day;
        if (readState().pinned) return; // pinned in the Dashboard: stay on it
        checkForUpdate().then(
          (r) => {
            if (r !== "current") say(`update check: ${r}`);
            if (r !== "off") writeVersion(r);
          },
          (e) => {
            say(`update check failed: ${e.message}`);
            writeVersion(`failed: ${e.message}`);
          }
        );
      }
    }, 5 * 60000);
    timer.unref();
  }

  async function stop() {
    stopping = true;
    if (timer) clearInterval(timer);
    if (settingsTimer) clearInterval(settingsTimer);
    if (stopWatching) stopWatching(); // the Settings watcher too, so it can't restart the gateway
    await stopChild();
  }

  /** Watch the Dashboard's settings: update.json, and the Open Dental keys drop box (control.js). */
  let control = null;
  let settingsTimer = null;
  let stopWatching = null;
  function watchDashboard({ pollMs = 5000 } = {}) {
    if (!hasBox()) return null;
    const { createControl } = require("./control");
    // #124: from the running version each time; a module with no preset shows in Settings → Status.
    // Checked against status.json on every pass, so a write that failed (Windows can refuse a
    // file another program has open) is simply made again next time.
    const syncModuleKeys = (opts) => {
      const r = moduleKeys().syncModuleKeys(opts);
      try {
        const want = r.skipped || [];
        let have;
        try {
          have = JSON.parse(fs.readFileSync(control.paths.statusFile, "utf8")).moduleKeysSkipped;
        } catch {}
        if (control && (want.length || have) && JSON.stringify(have || []) !== JSON.stringify(want)) control.setStatus({ moduleKeysSkipped: want });
      } catch {}
      return r;
    };
    const stageOf = () => {
      try {
        return JSON.parse(fs.readFileSync(configFile, "utf8")).stage || "live";
      } catch {
        return null;
      }
    };
    control = createControl({
      configDir,
      modulesDir,
      env,
      log: say,
      now,
      pollMs,
      getRunning: () => ({ version: (child && child.version) || activeDir().version, stage: stageOf() }),
      onKeysChanged: restart,
      syncKeys: () => syncModuleKeys({ configDir, modulesDir, log: say }).changed,
      extraInbox: ({ test, setStatus }) =>
        require("./backup").handleBackupInbox({
          box,
          configDir,
          env,
          version: (child && child.version) || activeDir().version,
          stage: () => stageOf() || env.TDC_STAGE || env.GATEWAY_STAGE || "live",
          setStatus,
          log: say,
          now,
          afterRestore: async () => {
            syncModuleKeys({ configDir, modulesDir, log: say });
            await restart();
            await test();
          },
        }),
    });
    const stopControl = control.start();
    settingsTimer = setInterval(() => pollUpdateSettings().catch((e) => say(`update.json: ${e.message}`)), pollMs);
    settingsTimer.unref();
    writeVersion(lastResult);
    say(`Dashboard settings: watching ${box}`);
    stopWatching = () => {
      stopControl();
      clearInterval(settingsTimer);
      stopWatching = null;
    };
    return () => stopWatching && stopWatching();
  }

  return { start, stop, schedule, checkForUpdate, activeDir, readState, compareVersions, pollUpdateSettings, rollBackNow, restart, watchDashboard, autoUpdateOn, control: () => control };
}

if (require.main === module) {
  const configDir = path.resolve(process.argv[2] || "/config");
  require("./config").loadEnvFile(path.join(configDir, ".env"));
  const r = createRunner({ configDir });
  r.start();
  r.watchDashboard();
  if (String(process.env.AUTO_UPDATE || "on").toLowerCase() !== "off") {
    r.schedule();
    // Also check a couple of minutes after starting, so a restart picks up a release.
    setTimeout(() => !r.readState().pinned && r.checkForUpdate().then((x) => log(`update check: ${x}`), (e) => log(`update check failed: ${e.message}`)), 120000).unref();
  } else log("automatic updates are off (AUTO_UPDATE=off)");
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => r.stop().then(() => process.exit(0)));
}

module.exports = { createRunner, compareVersions };
