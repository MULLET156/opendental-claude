"use strict";
/**
 * The gateway's part of the suite's settings backup (TDC-Office-Plan #77, opendental-claude #26).
 * The Dental Dashboard never reads the gateway's /config: it hands over only the key for this
 * part, through the same one-way drop box as the Open Dental keys.
 *
 *   Backup:  /module-settings/gateway/inbox/backup-<id>.json  { id, key, aad }   (key: base64, 32 bytes)
 *            → /module-settings/gateway/outbox/backup-<id>.part  { iv, tag, data }  (base64, mode 600)
 *   Restore: /module-settings/gateway/inbox/restore-<id>.part + restore-<id>.json  { id, key, aad }
 *            → our config and keys back in /config, fresh keys for the modules switched on,
 *              the connection test.
 *   status.json gets "backup" / "restore": { id, result, at }.
 *
 * The part is gzip'd JSON sealed with AES-256-GCM (12-byte IV) and the additional data
 * "tdc-office-backup/1/gateway". It holds gateway.config.json without the apps' key hashes
 * (keys are made fresh on restore), and the Open Dental address and keys and the lab sync
 * secret from .env. Not: logs/, code/, runner state. Nothing about a backup is logged except
 * the id and ok/failed (never the key, the part or its contents).
 */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const { parseEnv, updateEnvFile } = require("./control");
const { validateConfig, newKey, hashKey } = require("./config");

const AAD = "tdc-office-backup/1/gateway";
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ENV_KEYS = ["OD_BASE_URL", "OD_API_PLAN", "OD_DEVELOPER_KEY", "OD_CUSTOMER_KEY", "LAB_SYNC_SECRET"];
const MAX_FILE = 1024 * 1024;

/** AES-256-GCM over gzip(JSON). Returns { iv, tag, data } in base64. */
function sealPart(obj, key, { aad = AAD, iv = crypto.randomBytes(12) } = {}) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error("the part key must be 32 bytes");
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([c.update(zlib.gzipSync(Buffer.from(JSON.stringify(obj), "utf8"))), c.final()]);
  return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
}

/** The reverse of sealPart; throws if the key, the additional data or the part is wrong. */
function openPart(part, key, { aad = AAD } = {}) {
  if (!part || typeof part !== "object") throw new Error("not a backup part");
  const iv = Buffer.from(String(part.iv || ""), "base64");
  const tag = Buffer.from(String(part.tag || ""), "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("not a backup part");
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(tag);
  const plain = Buffer.concat([d.update(Buffer.from(String(part.data || ""), "base64")), d.final()]);
  return JSON.parse(zlib.gunzipSync(plain).toString("utf8"));
}

/** What goes in the gateway's part. */
/** "demo" | "real" | "not-set" from the gateway's status.json "opendental" (or an old part's stage). */
function whichOpenDental(v, stage) {
  if (v === "demo" || v === "real" || v === "not-set") return v;
  if (v === "ok" || v === "wrong-key") return "real";
  if (v === undefined && stage) return stage === "design" ? "demo" : "real";
  return "not-set";
}

function readStatusOpenDental(box) {
  try {
    return whichOpenDental(JSON.parse(fs.readFileSync(path.join(box, "status.json"), "utf8")).opendental);
  } catch {
    return "not-set";
  }
}

function partContents({ configDir, version, opendental = "not-set" }) {
  const cfg = JSON.parse(fs.readFileSync(path.join(configDir, "gateway.config.json"), "utf8"));
  let env = {};
  try {
    env = parseEnv(fs.readFileSync(path.join(configDir, ".env"), "utf8"));
  } catch {}
  const keys = {};
  for (const k of ENV_KEYS) if (env[k]) keys[k] = env[k];
  const config = { ...cfg, apps: (cfg.apps || []).map(({ keyHash, ...a }) => a) };
  // "opendental": which Open Dental it was on (#77, after #140); "stage" kept for older readers.
  return { part: "gateway", formatVersion: 1, version, opendental, stage: opendental === "demo" ? "design" : cfg.stage || "live", config, keys };
}

/** Read the small JSON request the Dashboard left: { id, key, aad }, checked. */
function readRequest(file, id) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.size > 4096) throw new Error("not a plain small file");
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!r || r.id !== id) throw new Error("the id doesn't match the file name");
  if (r.aad !== undefined && r.aad !== AAD) throw new Error("unexpected additional data");
  const key = Buffer.from(String(r.key || ""), "base64");
  if (key.length !== 32) throw new Error("the key isn't 32 bytes");
  return { id, key };
}

const rm = (f) => {
  try {
    fs.rmSync(f, { force: true });
  } catch {}
};

function compareVersions(a, b) {
  const p = (v) => (/^\d+\.\d+\.\d+$/.test(String(v)) ? String(v).split(".").map(Number) : [-1, -1, -1]);
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

/**
 * One pass over the inbox for backup and restore requests.
 * ctx: { box, configDir, version, stage(), setStatus(fields), afterRestore(), log, now }
 * Returns "backup" | "restore" | null.
 */
async function handleBackupInbox(ctx) {
  const { box, configDir, version, log = () => {}, now = () => new Date() } = ctx;
  const inbox = path.join(box, "inbox");
  let names;
  try {
    names = fs.readdirSync(inbox);
  } catch {
    return null;
  }
  const at = () => now().toISOString();

  // ---- backup
  for (const n of names) {
    const m = n.match(/^backup-(.+)\.json$/);
    if (!m) continue;
    const file = path.join(inbox, n);
    const id = ID_RE.test(m[1]) ? m[1] : null;
    let result = "failed";
    try {
      if (!id) throw new Error("bad id");
      const { key } = readRequest(file, id);
      rm(file);
      const part = sealPart(partContents({ configDir, version, opendental: readStatusOpenDental(box) }), key);
      const out = path.join(box, "outbox");
      fs.mkdirSync(out, { recursive: true });
      const dest = path.join(out, `backup-${id}.part`);
      fs.writeFileSync(`${dest}.tmp`, JSON.stringify(part), { mode: 0o600 });
      fs.renameSync(`${dest}.tmp`, dest);
      result = "ok";
    } catch (e) {
      log(`backup ${id || "(bad id)"}: failed (${e.code === "ENOENT" ? "no gateway config yet" : e.message.replace(/[A-Za-z0-9+/=]{24,}/g, "…")})`);
    } finally {
      rm(file);
    }
    if (result === "ok") log(`backup ${id}: ok`);
    ctx.setStatus({ backup: { id, result, at: at() } });
    return "backup";
  }

  // ---- restore (the Dashboard writes the .part first, then the .json)
  for (const n of names) {
    const m = n.match(/^restore-(.+)\.json$/);
    if (!m) continue;
    const file = path.join(inbox, n);
    const id = ID_RE.test(m[1]) ? m[1] : null;
    const partFile = id ? path.join(inbox, `restore-${id}.part`) : null;
    let result = "failed";
    let warning = null;
    try {
      if (!id) throw new Error("bad id");
      const { key } = readRequest(file, id);
      const st = fs.lstatSync(partFile);
      if (!st.isFile() || st.size > MAX_FILE) throw new Error("the part isn't a plain file");
      const contents = openPart(JSON.parse(fs.readFileSync(partFile, "utf8")), key);
      rm(file);
      rm(partFile);
      if (!contents || contents.part !== "gateway" || !contents.config || typeof contents.config !== "object") throw new Error("not the gateway's part");
      if (contents.version && compareVersions(contents.version, version) > 0) throw new Error(`made by a newer gateway (v${contents.version}); update first`);
      // Demo or real is no longer refused (#77, after #140): the gateway detects which Open
      // Dental it's on after the restore anyway. A difference is reported as a warning.
      const ours = ctx.stage();
      const was = whichOpenDental(contents.opendental, contents.stage);
      const now = readStatusOpenDental(box);
      if (was !== "not-set" && now !== "not-set" && was !== now) warning = { warning: "demo-real-mismatch", opendental: { backup: was, now } };
      // Every app gets a key nobody has; the modules switched on get fresh ones next (syncModuleKeys).
      const cfg = { ...contents.config, stage: ours };
      cfg.apps = (cfg.apps || []).map((a) => ({ ...a, keyHash: hashKey(newKey()) }));
      if (cfg.apps.length === 0 && !cfg.labSync) cfg.moduleKeys = "auto";
      validateConfig(cfg);
      const cfgFile = path.join(configDir, "gateway.config.json");
      fs.mkdirSync(path.join(configDir, "logs"), { recursive: true });
      fs.writeFileSync(`${cfgFile}.tmp`, JSON.stringify(cfg, null, 2) + "\n");
      fs.renameSync(`${cfgFile}.tmp`, cfgFile);
      const keys = {};
      for (const k of ENV_KEYS) if (contents.keys && typeof contents.keys[k] === "string" && contents.keys[k]) keys[k] = contents.keys[k];
      if (Object.keys(keys).length) updateEnvFile(path.join(configDir, ".env"), keys);
      if (ctx.env) Object.assign(ctx.env, keys);
      result = "ok";
    } catch (e) {
      result = "failed";
      log(`restore ${id || "(bad id)"}: ${result} (${String(e.message).replace(/[A-Za-z0-9+/=]{24,}/g, "…")})`);
    } finally {
      rm(file);
      if (partFile) rm(partFile);
    }
    if (result === "ok") {
      log(`restore ${id}: ok`);
      try {
        await ctx.afterRestore();
      } catch (e) {
        log(`restore ${id}: restored, but restarting failed (${e.message})`);
      }
    }
    if (warning) log(`restore ${id}: the backup was on the ${warning.opendental.backup} Open Dental, this gateway is on the ${warning.opendental.now} one`);
    ctx.setStatus({ restore: { id, result, at: at(), ...(result === "ok" && warning ? warning : {}) } });
    return "restore";
  }

  // A part with no request for more than a minute: delete it.
  for (const n of names) {
    if (!/^restore-.+\.part$/.test(n)) continue;
    const f = path.join(inbox, n);
    try {
      if (Date.now() - fs.statSync(f).mtimeMs > 60000) rm(f);
    } catch {}
  }
  return null;
}

module.exports = { sealPart, openPart, partContents, handleBackupInbox, AAD };
