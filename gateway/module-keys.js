"use strict";
/**
 * Module keys in the one-file install (TDC-Office-Plan CONTRACT §10, opendental-claude #25).
 *
 * The Dental Dashboard writes /module-settings/enabled.json (which modules are switched on). For each
 * module switched ON, the gateway makes a key with that module's preset and writes
 * GATEWAY_KEY=… into /module-settings/<id>/module.env (mode 600; MODULE_SECRET, written by the
 * Dashboard, is kept). For each module switched OFF, the app is disabled, its key replaced by
 * one nobody has, and GATEWAY_KEY removed. Apps that enabled.json doesn't mention are never
 * touched. Keys are never logged.
 *
 * enabled.json may be any of:
 *   { "daysheet": true, "voice": false }
 *   { "daysheet": { "enabled": true } }          ("on" works too)
 *   { "modules": { ... one of the above ... } }
 *   { "enabled": ["daysheet", "numbers"] }   or   ["daysheet", "numbers"]
 */

const fs = require("node:fs");
const path = require("node:path");
const { newKey, hashKey, validateConfig } = require("./config");
const { PRESETS, presetApp } = require("./presets");
const { parseEnv, updateEnvFile } = require("./control");

/** Module id (folder name) → gateway preset. The plan's ids and the presets' short names both work. */
const MODULE_PRESETS = {
  daysheet: "daysheet",
  "dental-daysheet": "daysheet",
  finder: "finder",
  "treatment-finder": "finder",
  voice: "voice",
  "voice-charting": "voice",
  // Voice Charting is Treatment Planner now (dental-office-suite, Ryan 2026-12-12): same preset.
  planner: "voice",
  "treatment-planner": "voice",
  numbers: "numbers",
  "practice-numbers": "numbers",
  lab: "lab",
  "lab-tracker": "lab",
  insurance: "insurance",
  notes: "notes",
  "smart-notes": "notes",
};

/** Modules that don't use Open Dental (manifest "opendental": "none"): no key, nothing logged. */
// Modules that never use Open Dental: no key, and never listed as "no gateway preset".
// Office Tasks' id is tasks (was maintenance, dental-office-suite 2026-12-13).
const NO_OPENDENTAL = new Set(["supply", "supply-room", "maintenance", "maintenance-tracker", "tasks", "office-tasks"]);

const ID_RE = /^[a-z][a-z0-9-]{0,40}$/;
const lastSkipped = new Map();

/** Map of module id → on/off, or null when there's no (readable) enabled.json. */
function readEnabled(modulesDir) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(modulesDir, "enabled.json"), "utf8"));
  } catch {
    return null;
  }
  const out = new Map();
  const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.enabled) ? raw.enabled : null;
  if (list) {
    for (const id of list) if (typeof id === "string" && ID_RE.test(id)) out.set(id, true);
    return out;
  }
  const obj = raw && typeof raw.modules === "object" && raw.modules && !Array.isArray(raw.modules) ? raw.modules : raw;
  if (!obj || typeof obj !== "object") return out;
  for (const [id, v] of Object.entries(obj)) {
    if (!ID_RE.test(id)) continue;
    const on = typeof v === "boolean" ? v : v && typeof v === "object" ? v.enabled === true || v.on === true : null;
    if (on !== null) out.set(id, on);
  }
  return out;
}

function readEnvFile(file) {
  try {
    return parseEnv(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Bring the config's module apps and each module.env in line with enabled.json.
 * Returns { changed, issued: [ids], revoked: [ids], skipped: [ids] }; changed means the
 * gateway must restart to use the new config.
 */
function syncModuleKeys({ configDir, modulesDir, log = () => {}, force = false }) {
  const result = { changed: false, issued: [], revoked: [], skipped: [] };
  const enabled = readEnabled(modulesDir);
  if (!enabled) return result;
  const cfgFile = path.join(configDir, "gateway.config.json");
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  } catch (e) {
    log(`module keys: can't read gateway.config.json (${e.message})`);
    return result;
  }
  if (!Array.isArray(cfg.apps)) cfg.apps = [];
  const writes = []; // module.env changes, made after the config is saved

  for (const [id, on] of enabled) {
    if (NO_OPENDENTAL.has(id)) continue;
    const preset = MODULE_PRESETS[id];
    if (!preset || !PRESETS[preset]) {
      if (on) result.skipped.push(id);
      continue;
    }
    const envFile = path.join(modulesDir, id, "module.env");
    const i = cfg.apps.findIndex((a) => a && a.name === id);
    const app = i >= 0 ? cfg.apps[i] : null;
    if (on) {
      const current = readEnvFile(envFile).GATEWAY_KEY;
      const fine = !force && app && !app.disabled && current && hashKey(current) === app.keyHash;
      if (fine) continue;
      const key = newKey();
      const entry = presetApp(id, preset, hashKey(key));
      if (i >= 0) cfg.apps[i] = entry;
      else cfg.apps.push(entry);
      writes.push({ id, envFile, values: { GATEWAY_KEY: key } });
      result.issued.push(id);
    } else {
      if (app && !app.disabled) {
        // Off: disabled, and its key replaced by one nobody has, so the old key never works again.
        cfg.apps[i] = { ...app, disabled: true, keyHash: hashKey(newKey()) };
        result.revoked.push(id);
      }
      if (readEnvFile(envFile).GATEWAY_KEY !== undefined) writes.push({ id, envFile, remove: ["GATEWAY_KEY"] });
    }
  }

  if (result.issued.length || result.revoked.length) {
    cfg.moduleKeys = "auto";
    refreshPresets(cfg);
    try {
      validateConfig(cfg);
    } catch (e) {
      log(`module keys: not changed, the new config wouldn't be valid (${e.message})`);
      return { ...result, issued: [], revoked: [] };
    }
    const tmp = `${cfgFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
    fs.renameSync(tmp, cfgFile);
    result.changed = true;
  }
  for (const w of writes) {
    try {
      fs.mkdirSync(path.dirname(w.envFile), { recursive: true });
      updateEnvFile(w.envFile, w.values || {}, { remove: w.remove || [] });
    } catch (e) {
      log(`module keys: couldn't write ${w.id}/module.env (${e.message})`);
    }
  }
  if (result.issued.length) log(`module keys: made a new key for ${result.issued.join(", ")}`);
  if (result.revoked.length) log(`module keys: switched off ${result.revoked.join(", ")}`);
  // Said once per change, not every pass.
  const skippedNow = result.skipped.join(",");
  if (skippedNow && skippedNow !== lastSkipped.get(modulesDir)) log(`module keys: no gateway preset for ${result.skipped.join(", ")}; skipped`);
  lastSkipped.set(modulesDir, skippedNow);
  return result;
}

/**
 * Bring module keys up to their current presets (#85). A module's key used to keep the
 * permissions it got the day it was made, so reports and rules added to a preset later never
 * reached it (and the runner in an old Docker image made new keys from its own old presets).
 * For apps that name their preset ("preset", e.g. from Windows Setup's APPS=), and in configs
 * whose module keys are made automatically (moduleKeys "auto"), apps named after a module: the allow rules, reports, actions, body limit, patient-name setting and
 * the preset's row limit follow the preset; the key, "disabled" and anything else are kept.
 * Changes cfg in place; returns the names it updated.
 */
function refreshPresets(cfg) {
  const updated = [];
  if (!cfg || !Array.isArray(cfg.apps)) return updated;
  cfg.apps = cfg.apps.map((app) => {
    // Apps that name their preset (Windows Setup's APPS=), and module keys made automatically.
    const preset =
      app && app.preset && PRESETS[app.preset] && app.preset !== "dev" ? app.preset : cfg.moduleKeys === "auto" && app ? MODULE_PRESETS[app.name] : null;
    if (!preset || !PRESETS[preset] || !app.keyHash) return app;
    const fresh = presetApp(app.name, preset, app.keyHash);
    const next = { ...app };
    for (const k of ["allow", "reports", "actions", "maxBodyBytes", "patientNames", "maxRows"]) {
      if (fresh[k] !== undefined) next[k] = fresh[k];
      else if (k !== "maxRows") delete next[k];
    }
    if (JSON.stringify(next) !== JSON.stringify(app)) updated.push(app.name);
    return next;
  });
  return updated;
}

/** refreshPresets on the config file; saves only if something changed and it's still valid. */
function refreshPresetsInFile(cfgFile, { log = () => {} } = {}) {
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return [];
  }
  const updated = refreshPresets(cfg);
  if (!updated.length) return [];
  try {
    validateConfig(cfg);
  } catch (e) {
    log(`module keys: permissions not updated, the config wouldn't be valid (${e.message})`);
    return [];
  }
  const tmp = `${cfgFile}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
  fs.renameSync(tmp, cfgFile);
  log(`module keys: updated permissions for ${updated.join(", ")}`);
  return updated;
}

/** A starting config for a new one-file install: no apps yet (the Dashboard switches them on). */
function initialConfig({ stage = "live" } = {}) {
  return {
    stage: stage === "design" ? "design" : "live",
    listen: { host: "127.0.0.1", port: 8787 },
    trustProxy: ["127.0.0.1", "::1"],
    auditLogDir: "logs",
    moduleKeys: "auto",
    apps: [],
  };
}

/** Write initialConfig() if there's no gateway.config.json yet. True if it did. */
function ensureConfig(configDir, { stage, log = () => {} } = {}) {
  const cfgFile = path.join(configDir, "gateway.config.json");
  if (fs.existsSync(cfgFile)) return false;
  fs.mkdirSync(path.join(configDir, "logs"), { recursive: true });
  fs.writeFileSync(cfgFile, JSON.stringify(initialConfig({ stage }), null, 2) + "\n");
  log(`new install: wrote ${cfgFile} (stage ${initialConfig({ stage }).stage}; module keys come from the Dashboard's switches)`);
  return true;
}

module.exports = { syncModuleKeys, refreshPresets, refreshPresetsInFile, readEnabled, initialConfig, ensureConfig, MODULE_PRESETS, NO_OPENDENTAL };
