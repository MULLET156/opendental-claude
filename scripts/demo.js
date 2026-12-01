#!/usr/bin/env node
"use strict";
/**
 * One command for module developers (issue #42): the demo Open Dental (an invented
 * practice) and the real gateway in front of it, on this computer only, with published
 * test keys.
 *
 *   npm run demo                         (or npm run dev, or double-click start-demo.cmd)
 *   npm run demo -- --port 8788 --od-port 30224 --today 2026-11-16 --fresh
 *
 * Demo data (and anything written to it) is kept in ./demo-data; --fresh starts over.
 * Then point a module at it:
 *   TDC_DEMO_ONLY=on
 *   GATEWAY_URL=http://127.0.0.1:8787
 *   GATEWAY_KEY=<the module's test key printed below>
 */

const fs = require("node:fs");
const path = require("node:path");
const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

(async () => {
  const dataDir = path.join(__dirname, "..", "demo-data");
  if (process.argv.includes("--fresh")) fs.rmSync(dataDir, { recursive: true, force: true });
  try {
    const s = await startDemoStack({
      port: Number(arg("port") || process.env.PORT || 8787),
      odPort: Number(arg("od-port") || 30223),
      today: arg("today") || null,
      dataDir,
      log: !process.argv.includes("--quiet"),
    });
    const today = s.office().today;
    console.log(`
The DEMO Open Dental (an invented practice, no real patients) and the gateway are running
on this computer only.
  Gateway:            ${s.url}   (its /health says "opendental": "demo")
  Demo Open Dental:   ${s.odUrl}
  Today in the demo:  ${today}
  Demo data kept in:  ${dataDir}   (npm run demo -- --fresh starts over)

For a module, set:
  TDC_DEMO_ONLY=on
  GATEWAY_URL=${s.url}
  GATEWAY_KEY=<its test key>

Test keys (open only this demo; never use them anywhere else):
${Object.entries(TEST_KEYS).map(([m, k]) => `  ${m.padEnd(9)} ${k}`).join("\n")}

Try:  curl ${s.url}/health
      curl -H "Authorization: Bearer ${TEST_KEYS.daysheet}" "${s.url}/v1/reports/daysheet?date=${today}"

Press Ctrl+C to stop.`);
    const stop = () => s.close().then(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } catch (e) {
    console.error(`Couldn't start the demo: ${e.code === "EADDRINUSE" ? "a port is already in use (is the demo already running? try --port / --od-port)" : e.message}`);
    process.exit(1);
  }
})();
