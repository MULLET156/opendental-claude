"use strict";
/**
 * Helper for the Windows setup script (setup.ps1). The script does the Windows
 * parts (downloads, permissions, the startup task); this does everything that
 * touches Open Dental or the config file, so it uses the gateway's own checks.
 *
 *   node setup-helper.js test-od   <config.json>   check the keys in .env reach Open Dental
 *   node setup-helper.js labs      <config.json>   list labs as JSON
 *   node setup-helper.js get       <config.json>   current settings as JSON (no secrets)
 *   node setup-helper.js write     <config.json>   write settings from SETUP_* variables;
 *                                                  makes keys for new apps (SETUP_APPS) and
 *                                                  prints them once in its JSON answer
 *   node setup-helper.js secret                    print a new lab sync secret
 *
 * Keys are read from the .env file next to the config, never from the command line.
 * Output is one line of JSON; exit code 1 on failure.
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { validateConfig, loadEnvFile, ConfigError, newKey, hashKey } = require("../config");
const { PRESETS, presetApp } = require("../presets");

// Presets Setup offers (not "dev", which is for local development only).
const SETUP_PRESETS = Object.keys(PRESETS).filter((k) => k !== "dev");

/**
 * SETUP_APPS: "name:preset, name2:preset" (preset defaults to readonly); "-name" removes that
 * app (and its key). Names are letters, digits, - and _. Returns [{ name, preset, remove }] or
 * throws a readable ConfigError.
 */
function parseApps(text) {
  const out = [];
  for (const part of String(text || "").split(/[,;]+/).map((s) => s.trim()).filter(Boolean)) {
    const remove = part.startsWith("-");
    const [rawName, rawPreset] = part.replace(/^-\s*/, "").split(":").map((s) => (s || "").trim());
    const name = rawName.toLowerCase();
    if (remove) {
      if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) throw new ConfigError(`APPS: "${rawName}" isn't a usable app name (letters, numbers, - and _ only).`);
      out.push({ name, remove: true });
      continue;
    }
    const preset = (rawPreset || "readonly").toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) throw new ConfigError(`APPS: "${rawName}" isn't a usable app name (letters, numbers, - and _ only).`);
    if (!SETUP_PRESETS.includes(preset)) throw new ConfigError(`APPS: "${rawPreset}" isn't a preset. Use one of: ${SETUP_PRESETS.join(", ")}.`);
    if (out.some((a) => a.name === name)) throw new ConfigError(`APPS: "${name}" is listed twice.`);
    out.push({ name, preset });
  }
  return out;
}
const { createClient } = require("../../core/odclient");

function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj) + "\n");
  process.exitCode = code;
}

function readRaw(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function client(file) {
  loadEnvFile(path.join(path.dirname(file), ".env"));
  const raw = readRaw(file);
  return createClient({
    baseUrl: process.env.OD_BASE_URL,
    developerKey: process.env.OD_DEVELOPER_KEY,
    customerKey: process.env.OD_CUSTOMER_KEY,
    plan: process.env.OD_API_PLAN || (raw && raw.openDental && raw.openDental.plan) || "standard",
    maxRetries: 1,
    timeoutMs: 15000,
  });
}

function explain(e) {
  const m = String(e && e.message ? e.message : e);
  if (/401/.test(m)) return "Open Dental refused the keys (401). Check both keys, and that the Customer Key is listed and enabled in Setup > Advanced Setup > API.";
  if (/403/.test(m)) return "The Customer Key doesn't have permission for this (403). Add the permission in the Developer Portal.";
  if (/Could not reach|network error|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|fetch failed|timed out|abort/i.test(m))
    return "Can't reach Open Dental at that address. Check the API Service shows Started in Tools > Misc Tools > Service Manager, and the address is right.";
  return m;
}

/**
 * Settings from the SETUP_* environment variables, merged into an existing config.
 * Returns the config; newKeys (keys made for new apps, shown once) is set on `made`.
 */
function buildConfig(raw, env, made = []) {
  const cfg = raw && typeof raw === "object" ? JSON.parse(JSON.stringify(raw)) : {};
  cfg.listen = cfg.listen || { host: "127.0.0.1", port: 8787 };
  // SETUP_NETWORK: "network" lets other computers on the office network call it; "local" only this one.
  if (env.SETUP_NETWORK === "network") cfg.listen = { ...cfg.listen, host: "0.0.0.0" };
  else if (env.SETUP_NETWORK === "local") cfg.listen = { ...cfg.listen, host: "127.0.0.1" };
  if (cfg.auditLogDir === undefined) cfg.auditLogDir = "logs";
  if (!Array.isArray(cfg.apps)) cfg.apps = [];
  // Drop the example apps' placeholder keys if someone copied the example file.
  cfg.apps = cfg.apps.filter((a) => !/^sha256:(\d)\1{63}$/.test(String(a && a.keyHash)));
  if (env.SETUP_STAGE === "design" || env.SETUP_STAGE === "live") cfg.stage = env.SETUP_STAGE;
  if (env.SETUP_OD_PLAN) cfg.openDental = { ...(cfg.openDental || {}), plan: env.SETUP_OD_PLAN };
  // Apps (APPS= in settings.txt): a key for each new name; a name already there keeps its key,
  // and its permissions follow the preset named (the gateway refreshes them on each update).
  for (const { name, preset, remove } of parseApps(env.SETUP_APPS)) {
    const i = cfg.apps.findIndex((a) => a && a.name === name);
    if (remove) {
      if (i >= 0) cfg.apps.splice(i, 1);
      continue;
    }
    if (i >= 0) {
      cfg.apps[i] = { ...cfg.apps[i], ...presetApp(name, preset, cfg.apps[i].keyHash), preset };
    } else {
      const key = newKey();
      cfg.apps.push({ ...presetApp(name, preset, hashKey(key)), preset });
      made.push({ name, preset, key });
    }
  }
  if (!cfg.openDental) cfg.openDental = { plan: "standard" };

  if (env.SETUP_LABSYNC === "1") {
    const inHouse = String(env.SETUP_IN_HOUSE || "")
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    cfg.labSync = {
      ...(cfg.labSync || {}),
      enabled: true,
      trackerUrl: env.SETUP_TRACKER_URL,
      syncFrom: env.SETUP_SYNC_FROM,
      inHouseLabs: inHouse,
      patientFormat: env.SETUP_PATIENT_FORMAT || "initial-last",
    };
    if (env.SETUP_SEND_PATNUM === "1") cfg.labSync.sendPatNum = true;
    else if (env.SETUP_SEND_PATNUM === "0") cfg.labSync.sendPatNum = false;
    if (cfg.labSync.intervalMinutes === undefined) cfg.labSync.intervalMinutes = 5;
    if (cfg.labSync.keepDays === undefined) cfg.labSync.keepDays = 30;
    if (cfg.labSync.readyNote === undefined) cfg.labSync.readyNote = "Lab case ready to deliver";
  } else if (env.SETUP_LABSYNC === "0" && cfg.labSync) {
    cfg.labSync.enabled = false;
  }
  return cfg;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const [cmd, file] = argv;
  const full = file ? path.resolve(file) : null;
  try {
    switch (cmd) {
      case "secret":
        return out({ ok: true, secret: crypto.randomBytes(32).toString("hex") });

      case "test-od": {
        const od = client(full);
        const provs = await od.request("GET", "/providers");
        return out({ ok: true, providers: Array.isArray(provs) ? provs.length : 0, cloud: od.isCloud });
      }

      case "labs": {
        const labs = await client(full).request("GET", "/laboratories");
        return out({
          ok: true,
          labs: (Array.isArray(labs) ? labs : [])
            .filter((l) => !(l.IsHidden === true || l.IsHidden === "true"))
            .map((l) => ({ num: l.LaboratoryNum, name: l.Description })),
        });
      }

      case "get": {
        const raw = readRaw(full);
        const ls = raw && raw.labSync;
        return out({
          ok: true,
          exists: !!raw,
          apps: raw && Array.isArray(raw.apps) ? raw.apps.filter((a) => !/^sha256:(\d)\1{63}$/.test(String(a && a.keyHash))).length : 0,
          appList: raw && Array.isArray(raw.apps)
            ? raw.apps.filter((a) => !/^sha256:(\d)\1{63}$/.test(String(a && a.keyHash))).map((a) => ({ name: a.name, preset: a.preset || "" }))
            : [],
          network: !!(raw && raw.listen && raw.listen.host && raw.listen.host !== "127.0.0.1" && raw.listen.host !== "localhost"),
          port: (raw && raw.listen && raw.listen.port) || 8787,
          presets: SETUP_PRESETS.map((k) => ({ name: k, description: PRESETS[k].description })),
          labSync: ls
            ? {
                enabled: ls.enabled !== false,
                trackerUrl: ls.trackerUrl || "",
                syncFrom: ls.syncFrom || "",
                inHouseLabs: (ls.inHouseLabs || []).join(","),
                patientFormat: ls.patientFormat || "initial-last",
                sendPatNum: ls.sendPatNum === true,
              }
            : null,
        });
      }

      case "write": {
        const made = [];
        const cfg = buildConfig(readRaw(full), env, made);
        validateConfig(cfg, { requireApps: false }); // throws a readable ConfigError
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, JSON.stringify(cfg, null, 2) + "\n");
        const runnable = cfg.apps.length > 0 || !!(cfg.labSync && cfg.labSync.enabled !== false);
        const network = cfg.listen.host !== "127.0.0.1" && cfg.listen.host !== "localhost";
        // New app keys appear here once (Setup shows them and saves them for the admin to copy).
        return out({ ok: true, runnable, network, port: cfg.listen.port || 8787, newKeys: made });
      }

      default:
        return out({ ok: false, error: `Unknown command "${cmd}"` }, 1);
    }
  } catch (e) {
    return out({ ok: false, error: e instanceof ConfigError ? e.message : explain(e) }, 1);
  }
}

if (require.main === module) main();

module.exports = { buildConfig, parseApps, main, SETUP_PRESETS };
