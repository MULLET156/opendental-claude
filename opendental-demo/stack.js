"use strict";
/**
 * The demo on one computer (issue #42): the demo Open Dental plus the REAL gateway in
 * front of it, connected exactly as in the office (the demo's address, stand-in keys,
 * demo/real detected). Module developers point GATEWAY_URL at it with a published test
 * key and TDC_DEMO_ONLY=on. Invented data only; this computer only.
 *
 *   npm run demo        (or npm run dev, or double-click start-demo.cmd)
 */

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { writeImages } = require("./fake-documents");
const { startDemoOpenDental } = require("./server");
const { createClient } = require("../core/odclient");
const { createGateway } = require("../gateway/app");
const { validateConfig, hashKey } = require("../gateway/config");
const { presetApp } = require("../gateway/presets");
const { createDetector, startProbe, DEMO_KEYS } = require("../gateway/detect");
const { version } = require("../package.json");

/** Published test keys: they open only this demo (loopback, invented data). Same values as before. */
const TEST_KEYS = {
  daysheet: "odg_test_daysheet_key_0001",
  finder: "odg_test_finder_key_0002",
  voice: "odg_test_voice_key_0003",
  numbers: "odg_test_numbers_key_0004",
  dev: "odg_test_dev_key_0005",
  lab: "odg_test_lab_key_0006",
  insurance: "odg_test_insurance_key_0007",
  notes: "odg_test_notes_key_0008",
};

async function startDemoStack({ port = 8787, odPort = 30223, host = "127.0.0.1", today = null, dataDir = null, keys = TEST_KEYS, log = false } = {}) {
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw new Error("The demo with published test keys runs on this computer only (127.0.0.1).");
  const od = await startDemoOpenDental({ port: odPort, host, today, dataDir });
  const detector = createDetector();
  // maxRows like the real gateway (server.js): each call passes its key's own limit (#129).
  const client = createClient({ baseUrl: od.url, ...DEMO_KEYS, maxRows: 20000, onResponse: (h) => detector.observe(h) });
  const config = validateConfig({
    listen: { host, port: port || 8787 }, // (port 0 = any free port, for tests)
    auditLogDir: null,
    maxRows: 5000,
    apps: Object.entries(keys).map(([preset, key]) => presetApp(preset, preset, hashKey(key))),
  });
  // A demo A to Z images folder with invented files (#147), like OD_IMAGES_DIR.
  const imagesDir = fs.mkdtempSync(path.join(os.tmpdir(), "odg-demo-images-"));
  writeImages(imagesDir, od.demo.office());
  config.imagesDir = imagesDir;
  // The demo office's "today" for checks that compare with it (plan_change, #142). Demo only.
  if (today) config.today = today;
  const handler = createGateway({ config, od: client, version, detect: detector.value });
  const server = http.createServer((req, res) => {
    const started = Date.now();
    if (log) res.on("finish", () => console.log(`${req.method} ${req.url.split("?")[0].replace(/\/\d+(?=\/|$)/g, "/{id}")} ${res.statusCode} ${Date.now() - started} ms`));
    handler(req, res);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  await client.request("GET", "/providers"); // so /health says "demo" from the start
  const stopProbe = startProbe({ od: client, detector });
  const url = `http://${host}:${server.address().port}`;
  return {
    url,
    odUrl: od.url,
    keys,
    office: () => od.demo.office(),
    reset: () => od.demo.reset(),
    close: async () => {
      stopProbe();
      server.closeAllConnections && server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await od.close();
      fs.rmSync(imagesDir, { recursive: true, force: true });
    },
  };
}

module.exports = { startDemoStack, TEST_KEYS };
