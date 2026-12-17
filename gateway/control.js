"use strict";
/**
 * Settings from the Dental Dashboard (TDC-Office-Plan CONTRACT §8 and §10, issue #70).
 * The runner uses this; nothing here is reachable over the network.
 *
 *   /module-settings/gateway/inbox/opendental.env   written by the Dashboard (OD_DEVELOPER_KEY=…,
 *                                           OD_CUSTOMER_KEY=…, and optionally OD_BASE_URL=…,
 *                                           the API Service address). We move the values into
 *                                           our own /config/.env and delete the file. The
 *                                           Dashboard keeps no copy and can't read /config.
 *                                           Only OD_BASE_URL and no keys = "use the demo Open
 *                                           Dental" (#145): if that address answers as the demo,
 *                                           the real keys are removed (never sent to the demo);
 *                                           if not, it's just a new address and the keys stay.
 *   /module-settings/gateway/inbox/test-now         empty; we run a harmless check and delete it.
 *   /module-settings/gateway/inbox/demo-reset       empty; we tell the demo Open Dental to start over
 *                                           (only when connected to the demo) and delete it.
 *   /module-settings/gateway/status.json            we write it: { opendental: "ok" | "demo" |
 *                                           "wrong-key" | "unreachable" | "not-set", testedAt,
 *                                           keysSetAt, stage, version, demoReset: { at, result:
 *                                           "ok" | "failed" | "not-demo" }, moduleKeysSkipped: [module
 *                                           ids switched on that this gateway has no preset for] }.
 *                                           Never key values or patient data.
 *
 *   /module-settings/gateway/office.json    with providers.json (dental-office-suite#460): { updatedAt,
 *                                           teeth: "universal" | "fdi" | "haderup" | "palmer" },
 *                                           from Open Dental's tooth-numbering setting.
 *   /module-settings/gateway/providers.json we write it at start and hourly (CONTRACT §8, plan #87):
 *                                           { updatedAt, providers: [{ provNum, abbr, name, odColor,
 *                                           hidden, hygienist }] }. Staff only; only those six
 *                                           fields (Open Dental's provider record also has an SSN
 *                                           and a birthdate, which are never copied).
 *
 * The check reads only GET /providers (staff, not patients) and keeps nothing from it.
 * Key values are never logged, printed or written anywhere but /config/.env (mode 600).
 */

const fs = require("node:fs");
const path = require("node:path");
const { odSettings, probeDemo } = require("./detect");

const KEY_NAMES = ["OD_DEVELOPER_KEY", "OD_CUSTOMER_KEY"];
const MAX_INBOX_BYTES = 4096;
const KEY_RE = /^[A-Za-z0-9._-]{8,200}$/;

/** Parse KEY=value lines (BOM, CRLF, quotes and comments allowed). */
function parseEnv(text) {
  const out = {};
  for (const raw of String(text).replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** Set (or remove) some KEY=value lines in an env file, keeping every other line. Atomic, mode 600. */
function updateEnvFile(file, values, { remove = [] } = {}) {
  let lines = [];
  try {
    lines = fs.readFileSync(file, "utf8").replace(/^﻿/, "").split(/\r?\n/);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const left = new Map(Object.entries(values));
  const drop = new Set(remove);
  lines = lines.filter((l) => {
    const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    return !(m && drop.has(m[1]));
  });
  lines = lines.map((l) => {
    const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && left.has(m[1])) {
      const v = left.get(m[1]);
      left.delete(m[1]);
      return `${m[1]}=${v}`;
    }
    return l;
  });
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  for (const [k, v] of left) lines.push(`${k}=${v}`);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, lines.join("\n") + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

/** Read a small regular file (never a link, folder or device), or null if it isn't there. */
function readSmallFile(file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  if (!st.isFile()) throw new Error(`${path.basename(file)} isn't a plain file`);
  if (st.size > MAX_INBOX_BYTES) throw new Error(`${path.basename(file)} is too large`);
  return fs.readFileSync(file, "utf8");
}

function removeQuietly(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {}
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode: 0o644 });
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

/** Open Dental's provColor ("164,164,255", or an ARGB number) as #RRGGBB, or null. */
function odColor(v) {
  if (v === null || v === undefined || v === "") return null;
  let r, g, b;
  const s = String(v).trim();
  const m = s.match(/^(\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})$/);
  if (m) [r, g, b] = m.slice(1).map(Number);
  else if (/^#[0-9a-f]{6}$/i.test(s)) return s.toUpperCase();
  else if (/^-?\d+$/.test(s)) {
    const n = Number(s) >>> 0;
    [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  } else return null;
  if ([r, g, b].some((x) => x > 255)) return null;
  return "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
}

const yes = (v) => v === true || v === 1 || String(v).toLowerCase() === "true" || v === "1";

/** Only the six fields the Dashboard needs, from Open Dental's provider records. */
function providerList(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((p) => p && Number.isInteger(Number(p.ProvNum)) && Number(p.ProvNum) > 0)
    .map((p) => ({
      provNum: Number(p.ProvNum),
      abbr: String(p.Abbr || ""),
      name: String(p.PreferredName || [p.FName, p.LName].filter(Boolean).join(" ") || p.Abbr || "").trim(),
      odColor: odColor(p.provColor !== undefined ? p.provColor : p.ProvColor),
      hidden: yes(p.IsHidden),
      hygienist: yes(p.IsSecondary),
    }))
    .sort((a, b) => a.provNum - b.provNum);
}

/** "ok" | "demo" | "wrong-key" | "unreachable" | "not-set" for one harmless Open Dental call. */
async function testOpenDental({ env, createClient, demoChosen = false }) {
  const s = odSettings(env);
  if (!s) return "not-set";
  const r = await probeDemo(s, createClient);
  if (r.ok) return r.demo ? "demo" : s.demoKeys ? "not-set" : "ok";
  const e = r.error;
  if (e && (e.status === 401 || e.status === 403 || e.code === "auth")) return s.demoKeys ? "not-set" : "wrong-key";
  // No keys: "unreachable" only when the Dashboard chose the demo (it's down); else keys are missing.
  return s.demoKeys && !demoChosen ? "not-set" : "unreachable";
}

/**
 * createControl({ configDir, modulesDir, env, createClient, getRunning, onKeysChanged, log, now })
 *   poll()   one pass: keys inbox, then test-now. Returns what it did.
 *   test()   run the check and write status.json.
 *   start()  poll every few seconds and test hourly (timers don't keep the process alive).
 */
function createControl({
  configDir,
  modulesDir,
  id = "gateway",
  env = process.env,
  createClient = require("../core/odclient").createClient,
  getRunning = () => ({}),
  onKeysChanged = async () => {},
  syncKeys = null, // () => boolean: bring module keys in line with enabled.json; true if the config changed
  extraInbox = null, // async (api) => string|null: backup and restore requests (backup.js)
  log = () => {},
  now = () => new Date(),
  pollMs = 5000,
  testEveryMs = 60 * 60 * 1000,
}) {
  const box = path.join(modulesDir, id);
  const inbox = path.join(box, "inbox");
  const keysFile = path.join(inbox, "opendental.env");
  const testFile = path.join(inbox, "test-now");
  const resetFile = path.join(inbox, "demo-reset");
  const statusFile = path.join(box, "status.json");
  const envFile = path.join(configDir, ".env");
  const metaFile = path.join(configDir, "control.json"); // our own: { keysSetAt }
  let busy = false;
  let last = readJson(statusFile, {});

  /** The keys in effect: /config/.env, with anything set in the environment on top. */
  function effectiveEnv() {
    let file = {};
    try {
      file = parseEnv(fs.readFileSync(envFile, "utf8"));
    } catch {}
    const out = { ...file };
    for (const k of ["OD_BASE_URL", "OD_API_PLAN", ...KEY_NAMES]) if (env[k]) out[k] = env[k];
    return out;
  }

  /**
   * office.json (dental-office-suite#460, Ryan #436: tooth numbers follow Open Dental): the
   * office's tooth-numbering system, from Open Dental's UseInternationalToothNumbers preference.
   * One office setting, no patient data. Left as it was when Open Dental doesn't answer.
   */
  async function writeOffice(od) {
    try {
      const got = await od.request("GET", "/preferences", { params: { PrefName: "UseInternationalToothNumbers" } });
      const row = (Array.isArray(got) ? got : [got]).find((x) => x && x.PrefName === "UseInternationalToothNumbers");
      if (!row) return false;
      const teeth = { 0: "universal", 1: "fdi", 2: "haderup", 3: "palmer" }[String(row.ValueString ?? "0").trim()] || "universal";
      writeJson(path.join(box, "office.json"), { updatedAt: now().toISOString(), teeth });
      return true;
    } catch (err) {
      log(`couldn't update office.json: ${err.message}`);
      return false;
    }
  }

  /** Write providers.json from Open Dental (staff only). True if written. */
  async function writeProviders() {
    const s = odSettings(effectiveEnv());
    if (!s) return false;
    try {
      const { demoKeys, ...opts } = s;
      const od = createClient({ ...opts, maxRows: 1000 });
      // getAll returns { rows, truncated }; request returns the plain list.
      const got = od.getAll ? await od.getAll("/providers") : await od.request("GET", "/providers");
      const rows = Array.isArray(got) ? got : (got && got.rows) || [];
      writeJson(path.join(box, "providers.json"), { updatedAt: now().toISOString(), providers: providerList(rows) });
      await writeOffice(od);
      return true;
    } catch (err) {
      log(`couldn't update providers.json: ${err.message}`);
      return false;
    }
  }

  async function test() {
    const result = await testOpenDental({ env: effectiveEnv(), createClient, demoChosen: !!readJson(metaFile, {}).demo });
    const meta = readJson(metaFile, {});
    const r = getRunning() || {};
    last = {
      ...keep(),
      opendental: result,
      testedAt: now().toISOString(),
      keysSetAt: meta.keysSetAt || null,
      stage: result === "demo" ? "design" : result === "ok" ? "live" : r.stage || null,
      version: r.version || null,
    };
    try {
      writeJson(statusFile, last);
    } catch (e) {
      log(`couldn't write status.json: ${e.message}`);
    }
    return result;
  }

  /** The backup/restore results already in status.json, kept across tests. */
  function keep() {
    const cur = readJson(statusFile, {});
    const out = {};
    for (const k of ["backup", "restore", "demoReset", "moduleKeysSkipped"]) if (cur[k]) out[k] = cur[k];
    return out;
  }

  /** Merge fields into status.json (backup and restore results). */
  function setStatus(fields) {
    last = { ...readJson(statusFile, {}), ...fields };
    try {
      writeJson(statusFile, last);
    } catch (e) {
      log(`couldn't write status.json: ${e.message}`);
    }
  }

  /** Move the keys from the drop box into /config/.env. True if they changed. */
  async function takeKeys() {
    let text;
    try {
      text = readSmallFile(keysFile);
    } catch (e) {
      log(`Open Dental keys from the Dashboard not used: ${e.message}`);
      removeQuietly(keysFile);
      return false;
    }
    if (text === null) return false;
    removeQuietly(keysFile); // the Dashboard keeps no copy, and neither does the drop box
    const got = parseEnv(text);
    const values = {};
    if (got.OD_BASE_URL) {
      let u;
      try {
        u = new URL(got.OD_BASE_URL);
      } catch {}
      if (!u || !["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) {
        log("Open Dental settings from the Dashboard not used: OD_BASE_URL isn't a plain http(s) address");
        return false;
      }
      values.OD_BASE_URL = u.href.replace(/\/+$/, "");
    }
    for (const k of KEY_NAMES) {
      if (got[k] === undefined || got[k] === "") continue;
      if (!KEY_RE.test(got[k])) {
        log(`Open Dental keys from the Dashboard not used: ${k} has unexpected characters`);
        return false;
      }
      values[k] = got[k];
    }
    if (!Object.keys(values).length) {
      log("Open Dental keys from the Dashboard not used: the file had no OD_DEVELOPER_KEY, OD_CUSTOMER_KEY or OD_BASE_URL");
      return false;
    }
    // Only an address: "use the demo Open Dental" (#145). Drop the real keys only if that
    // address really is the demo, so they're never sent to it; otherwise it's a new address.
    let remove = [];
    if (values.OD_BASE_URL && !values.OD_DEVELOPER_KEY && !values.OD_CUSTOMER_KEY) {
      const r = await probeDemo(odSettings({ OD_BASE_URL: values.OD_BASE_URL }), createClient);
      if (r.demo) {
        remove = KEY_NAMES;
        log("Switching to the demo Open Dental; the real Open Dental keys are removed from this gateway");
      }
    }
    updateEnvFile(envFile, values, { remove });
    for (const k of remove) delete env[k];
    Object.assign(env, values);
    const demo = remove.length > 0 || (!!readJson(metaFile, {}).demo && !values.OD_DEVELOPER_KEY);
    writeJson(metaFile, { ...readJson(metaFile, {}), keysSetAt: now().toISOString(), demo });
    log(`Open Dental keys updated from the Dashboard (${Object.keys(values).join(", ")})`);
    return true;
  }

  async function poll() {
    if (busy) return "busy";
    busy = true;
    try {
      if (!fs.existsSync(box) && !fs.existsSync(modulesDir)) return "no-box";
      fs.mkdirSync(inbox, { recursive: true });
      const keysChanged = syncKeys ? syncKeys() : false;
      if (await takeKeys()) {
        await onKeysChanged();
        if (["ok", "demo"].includes(await test())) await writeProviders();
        removeQuietly(testFile);
        return "keys";
      }
      if (fs.existsSync(resetFile)) {
        removeQuietly(resetFile);
        await demoReset();
        return "demo-reset";
      }
      if (extraInbox) {
        const done = await extraInbox({ test, setStatus });
        if (done) return done;
      }
      if (keysChanged) {
        await onKeysChanged();
        if (fs.existsSync(testFile)) removeQuietly(testFile);
        await test();
        return "modules";
      }
      if (fs.existsSync(testFile)) {
        removeQuietly(testFile);
        await test();
        return "tested";
      }
      return "idle";
    } finally {
      busy = false;
    }
  }

  /**
   * Reset demo data (#145): only when the Open Dental in use answers as the demo. The demo
   * takes POST <address>/tdc-demo/reset. A real Open Dental is never asked anything but
   * the harmless provider list.
   */
  async function demoReset() {
    const s = odSettings(effectiveEnv());
    let result = "not-demo";
    if (s) {
      const r = await probeDemo(s, createClient);
      if (r.demo) {
        try {
          const { demoKeys, ...opts } = s;
          await createClient({ ...opts, maxRows: 5 }).request("POST", "/tdc-demo/reset", { body: {} });
          result = "ok";
        } catch (e) {
          log(`demo reset failed: ${e.message}`);
          result = "failed";
        }
      }
    }
    log(`Reset demo data: ${result}`);
    setStatus({ demoReset: { at: now().toISOString(), result } });
    return result;
  }

  function start() {
    const t1 = setInterval(() => poll().catch((e) => log(`settings check failed: ${e.message}`)), pollMs);
    const t2 = setInterval(() => !busy && test().then((r) => (r === "ok" || r === "demo") && writeProviders()).catch(() => {}), testEveryMs);
    for (const t of [t1, t2]) if (t.unref) t.unref();
    setTimeout(
      () =>
        poll()
          .then((r) => (r !== "keys" ? test() : last.opendental))
          .then((r) => (r === "ok" || r === "demo") && writeProviders())
          .catch(() => {}),
      1000
    ).unref();
    return () => {
      clearInterval(t1);
      clearInterval(t2);
    };
  }

  return { poll, test, setStatus, writeProviders, demoReset, start, status: () => last, paths: { box, inbox, keysFile, testFile, resetFile, statusFile, envFile } };
}

module.exports = { createControl, parseEnv, updateEnvFile, testOpenDental, providerList, odColor };
