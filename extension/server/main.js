"use strict";
/**
 * The Open Dental connector itself. Started by index.js (the launcher), which picks
 * either the copy inside the extension or a newer one it downloaded (self-update.js).
 * This file and core/ are what a connector update replaces; index.js never changes
 * without a reinstall, so keep run()'s options backward compatible.
 *
 *   node main.js --selftest   builds the tools without connecting and exits 0
 *                             (the launcher runs this on a download before using it)
 */

// In the packed extension and in a download, core/ sits next to this file; in the repo it is two levels up.
function load(mod) {
  try {
    return require(`./core/${mod}`);
  } catch (e) {
    if (e.code !== "MODULE_NOT_FOUND") throw e;
    return require(`../../core/${mod}`);
  }
}
const { createClient } = load("odclient");
const { buildTools } = load("tools");
const { buildClinicalTools } = load("clinical-tools");
const { buildLabTools } = load("lab-tools");
const { buildMedicationTools } = load("medication-tools");
const { createMcpHandler, serveStdio } = load("mcp-stdio");
const { createUpdateChecker, withUpdateNotice } = load("update-check");

const log = (...a) => console.error("[opendental]", ...a);

// Unfilled optional settings can arrive as a literal "${user_config.x}".
function setting(name, fallback = "") {
  const v = (process.env[name] || "").trim();
  return !v || v.startsWith("${") ? fallback : v;
}

function buildAll() {
  let od;
  let configError = null;
  try {
    od = createClient({
      baseUrl: setting("OD_BASE_URL"),
      developerKey: setting("OD_DEVELOPER_KEY"),
      customerKey: setting("OD_CUSTOMER_KEY"),
      maxRows: Number(setting("OD_MAX_ROWS", "500")),
      plan: setting("OD_API_PLAN", "standard"),
    });
  } catch (e) {
    // Keep running so Claude can report the problem instead of a dead connector.
    configError = e;
    od = createClient({});
  }
  const allowWrites = setting("OD_ALLOW_WRITES", "false").toLowerCase() === "true";
  const allowChartChanges = setting("OD_ALLOW_CHART_CHANGES", "false").toLowerCase() === "true";
  // The Insurance tools (core/insurance-tools.js) are for the Insurance module only; Claude doesn't get them.
  let tools = [...buildTools(od, { allowWrites, allowChartChanges }), ...buildClinicalTools(od, { allowChartChanges }), ...buildMedicationTools(od, { allowChartChanges }), ...buildLabTools(od, { allowWrites })];
  if (configError) {
    tools = tools.map((t) => ({ ...t, run: async () => { throw configError; } }));
  }
  return { od, tools, allowWrites, allowChartChanges, configError };
}

/**
 * Show the self-updater's state in od_connection_check, and check GitHub again right
 * then when the last check is more than an hour old (the answer doesn't wait for it).
 */
function withSelfUpdateStatus(tools, selfUpdate) {
  return tools.map((t) =>
    t.name !== "od_connection_check"
      ? t
      : {
          ...t,
          run: async (args) => {
            const result = await t.run(args);
            if (!result || typeof result !== "object" || Array.isArray(result)) return result;
            selfUpdate.checkSoon(60 * 60 * 1000);
            return { ...result, connector: selfUpdate.status() };
          },
        },
  );
}

/**
 * A new version counts as working as soon as Claude has its tool list, not only after
 * staying up 20 seconds. Claude Desktop starts several copies of the connector at once
 * (the app, each chat, the computer bridge); with the 20-second rule alone, three quick
 * starts marked a good version broken (Ryan's computer, 2026-12-10: 0.39.0 skipped).
 * confirm() is in every launcher since 0.33, so this works with older installs too.
 */
function confirmOnHandshake(handler, selfUpdate) {
  if (!selfUpdate || typeof selfUpdate.confirm !== "function") return handler;
  let done = false;
  return async (msg) => {
    const res = await handler(msg);
    if (!done && msg && msg.method === "tools/list" && res && res.result) {
      done = true;
      try {
        selfUpdate.confirm();
      } catch (e) {
        log(`couldn't confirm this version: ${e.message}`);
      }
    }
    return res;
  };
}

/**
 * version:   the version of this code (what's running)
 * selfUpdate: the launcher's updater, or null when updating itself is off
 */
function run({ version, selfUpdate = null } = {}) {
  if (!version) version = require("../manifest.json").version;
  let { od, tools, allowWrites, allowChartChanges, configError } = buildAll();

  if (selfUpdate) {
    tools = withSelfUpdateStatus(tools, selfUpdate);
  } else {
    // Updating itself is off: just say when a newer one is out.
    const updates = createUpdateChecker({ version, enabled: setting("OD_CHECK_UPDATES", "true").toLowerCase() !== "false", log });
    tools = withUpdateNotice(tools, updates);
    updates.start();
  }

  const handler = createMcpHandler({
    name: "opendental",
    version,
    tools,
    log,
    instructions:
      "Open Dental practice data. Resolve providers and operatories to numbers first. Never guess between patients with similar names. Prefer od_run_report over custom SQL. Before any CHANGE or CHART CHANGE tool, state the exact change and wait for the user's yes. Never diagnose or choose treatment; record what the dentist decides. Never sign notes or plans.",
  });

  serveStdio(confirmOnHandshake(handler, selfUpdate), { log });
  log(`started v${version}; ${od.baseUrl}; schedule changes ${allowWrites ? "allowed" : "off"}; chart changes ${allowChartChanges ? "allowed" : "off"}${configError ? "; CONFIG ERROR: " + configError.message : ""}`);
  return handler;
}

if (require.main === module) {
  if (process.argv.includes("--selftest")) {
    const { tools } = buildAll();
    if (!tools.length || tools.some((t) => !t.name || typeof t.run !== "function")) process.exit(1);
    process.stdout.write(`ok ${tools.length}\n`);
    process.exit(0);
  }
  run();
}

module.exports = { run, buildAll, confirmOnHandshake };
