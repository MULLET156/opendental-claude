#!/usr/bin/env node
"use strict";
/**
 * Open Dental app gateway — start the server.
 *
 *   OD_DEVELOPER_KEY=... OD_CUSTOMER_KEY=... OD_BASE_URL=... \
 *   node gateway/server.js [path/to/gateway.config.json]
 *
 * The Open Dental keys come from environment variables (or a .env file next to
 * the config), never from the config file, so the config can be shared safely.
 */

const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { createClient } = require("../core/odclient");
const { loadConfig, loadEnvFile, ConfigError } = require("./config");
const { createGateway } = require("./app");
const { createDetector, startProbe } = require("./detect");
const { startLabSync } = require("./lab-sync");
const { version } = require("../package.json");

/** Started by the runner: stop when it's gone (checked every 5 seconds). */
function watchParent(pid, exit = () => process.exit(0), everyMs = 5000) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  const t = setInterval(() => {
    try {
      process.kill(n, 0);
    } catch (e) {
      if (e.code === "ESRCH") {
        console.log("The runner that started this gateway has stopped; stopping too.");
        clearInterval(t);
        exit();
      }
    }
  }, everyMs);
  t.unref();
  return t;
}

/** An Open Dental client that answers every call with "keys not set" (503). */
function waitingForKeys(od) {
  const { ODError } = require("../core/odclient");
  const fail = async () => {
    throw new ODError("Open Dental keys aren't set yet. Enter them in the Dental Dashboard (Settings → Connections).", { code: "not_configured" });
  };
  return new Proxy(od, {
    get(target, prop) {
      if (["request", "getAll", "shortQuery", "runReport"].includes(prop)) return fail;
      return target[prop];
    },
  });
}

function main() {
  watchParent(process.env.GATEWAY_PARENT_PID);
  const configPath = path.resolve(process.argv[2] || process.env.GATEWAY_CONFIG || "gateway.config.json");
  loadEnvFile(path.join(path.dirname(configPath), ".env"));

  let config;
  try {
    config = loadConfig(configPath);
  } catch (e) {
    console.error(e instanceof ConfigError ? `Config problem: ${e.message}` : e);
    process.exit(1);
  }
  if (process.env.GATEWAY_PORT) config.listen.port = Number(process.env.GATEWAY_PORT);
  if (process.env.GATEWAY_HOST) config.listen.host = process.env.GATEWAY_HOST;

  const detector = createDetector();
  let od;
  try {
    od = createClient({
      onResponse: (headers) => detector.observe(headers),
      baseUrl: process.env.OD_BASE_URL,
      developerKey: process.env.OD_DEVELOPER_KEY,
      customerKey: process.env.OD_CUSTOMER_KEY,
      maxRows: config.maxRows,
      plan: process.env.OD_API_PLAN || config.openDental.plan,
      minIntervalMs: process.env.OD_MIN_INTERVAL_MS ?? config.openDental.minIntervalMs,
    });
  } catch (e) {
    console.error(`Open Dental settings problem: ${e.message}`);
    process.exit(1);
  }
  // No keys yet (a new install: they're entered in the Dental Dashboard): keep running so
  // /health answers, and say so on every Open Dental call. The runner restarts us when the
  // keys arrive.
  const keysSet = !!(process.env.OD_DEVELOPER_KEY && process.env.OD_CUSTOMER_KEY);
  if (!keysSet) {
    console.error("Open Dental keys aren't set yet: enter them in the Dental Dashboard (Settings → Connections), or set OD_DEVELOPER_KEY and OD_CUSTOMER_KEY in the .env next to the config. Waiting.");
    od = waitingForKeys(od);
  }

  const handler = createGateway({ config, od, version, detect: keysSet ? detector.value : null });
  let stopProbe = () => {};
  if (keysSet) {
    stopProbe = startProbe({ od, detector, log: (m) => console.error(m) });
    const said = setInterval(() => {
      if (detector.value() === "not-set") return;
      console.log(`Open Dental: ${detector.value() === "demo" ? "the DEMO Open Dental (invented practice)" : "a real Open Dental"}`);
      clearInterval(said);
    }, 1000);
    if (said.unref) said.unref();
  }
  const server = config.tls
    ? https.createServer({ cert: fs.readFileSync(config.tls.certFile), key: fs.readFileSync(config.tls.keyFile) }, handler)
    : http.createServer(handler);
  server.headersTimeout = 30000;
  server.requestTimeout = 180000;

  server.listen(config.listen.port, config.listen.host, () => {
    const scheme = config.tls ? "https" : "http";
    console.log(`Open Dental gateway v${version} listening on ${scheme}://${config.listen.host}:${config.listen.port}`);
    console.log(`Open Dental: ${od.baseUrl} (${od.isCloud ? `cloud, one request every ${od.minIntervalMs / 1000} s` : "local network, not throttled"})`);
    console.log(`Apps: ${config.apps.map((a) => a.name + (a.disabled ? " (disabled)" : "")).join(", ")}`);
    if (!config.tls && !["127.0.0.1", "localhost", "::1"].includes(config.listen.host)) {
      console.log("Note: serving plain http on the network. Keep this on your office LAN or put it behind HTTPS.");
    }
  });

  // Lab tracker sync (optional): pushes lab cases out and writes "ready"/"sent" back.
  let stopSync = () => {};
  if (config.labSync && !keysSet) console.log("Lab tracker sync: waiting for the Open Dental keys.");
  else if (config.labSync) {
    try {
      stopSync = startLabSync({ od, cfg: config.labSync, secret: process.env.LAB_SYNC_SECRET, audit: handler.audit || (() => {}) });
      console.log(`Lab tracker sync: every ${config.labSync.intervalMinutes} min to ${new URL(config.labSync.trackerUrl).host}, cases created since ${config.labSync.syncFrom}`);
    } catch (e) {
      console.error(`Lab tracker sync not started: ${e.message}`);
    }
  }

  const stop = () => {
    stopProbe();
    stopSync();
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (require.main === module) main();

module.exports = { watchParent, waitingForKeys };
