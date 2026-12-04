#!/usr/bin/env node
"use strict";
/**
 * Build the installable files into dist/ with no npm dependencies:
 *   dist/opendental-<version>.mcpb    Claude desktop extension (the connector)
 *   dist/opendental-<version>.plugin  Claude plugin (the skills)
 *   dist/opendental-gateway-windows-<version>.zip  app gateway with the Windows setup
 *
 *   node scripts/build.js
 */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");

// ------------------------------------------------------------------ tiny zip writer

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** entries: [{ name: "dir/file.txt", data: Buffer }] -> Buffer */
function zip(entries) {
  const DOS_TIME = 0; // 00:00:00
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // fixed date keeps builds reproducible
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4); // made by: unix, v3.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(useDeflate ? 8 : 0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // -rw-r--r--
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

// ------------------------------------------------------------------ helpers

function walk(dir, base = dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name === ".DS_Store" || ent.name === "node_modules") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(full, base));
    else out.push({ name: path.relative(base, full).split(path.sep).join("/"), data: fs.readFileSync(full) });
  }
  return out;
}

const read = (p) => fs.readFileSync(path.join(ROOT, p));

// ------------------------------------------------------------------ build

const CONNECTOR_CORE = ["odclient.js", "reports.js", "tools.js", "clinical-tools.js", "lab-tools.js", "medication-tools.js", "insurance-tools.js", "appointment-plan.js", "mcp-stdio.js", "update-check.js"];

function buildExtension() {
  const manifest = JSON.parse(read("extension/manifest.json"));
  const pkg = JSON.parse(read("package.json"));
  if (manifest.version !== pkg.version) {
    throw new Error(`Version mismatch: extension/manifest.json ${manifest.version} vs package.json ${pkg.version}`);
  }
  const entries = [
    { name: "manifest.json", data: read("extension/manifest.json") },
    { name: "server/index.js", data: read("extension/server/index.js") },
    { name: "server/main.js", data: read("extension/server/main.js") },
    { name: "server/self-update.js", data: read("extension/server/self-update.js") },
    { name: "server/tar.js", data: read("gateway/tar.js") },
    ...CONNECTOR_CORE.map((f) => ({ name: `server/core/${f}`, data: read(`core/${f}`) })),
    { name: "README.md", data: read("extension/README.md") },
    { name: "LICENSE", data: read("LICENSE") },
  ];
  if (fs.existsSync(path.join(ROOT, "extension/icon.png"))) entries.push({ name: "icon.png", data: read("extension/icon.png") });
  return zip(entries);
}

function buildPlugin() {
  const manifest = JSON.parse(read("plugin/.claude-plugin/plugin.json"));
  const pkg = JSON.parse(read("package.json"));
  if (manifest.version !== pkg.version) {
    throw new Error(`Version mismatch: plugin.json ${manifest.version} vs package.json ${pkg.version}`);
  }
  return zip(walk(path.join(ROOT, "plugin")));
}

const WINDOWS_README = `Open Dental Gateway for Windows
==============================

A small program for your Open Dental server that lets your own apps, reports and
dashboards use Open Dental safely: each app gets its own key and only the
permissions you pick. Open Dental's keys stay on the server.

1. Extract this whole zip (right-click > Extract All).
2. Optional but easiest: open settings.txt in Notepad, fill in your Open Dental
   keys and the apps you want keys for (e.g. APPS=my-dashboard:readonly), and
   save. Setup then uses those answers instead of asking, and blanks the
   Open Dental keys out of the file once they're saved securely.
3. Double-click Setup.cmd. Windows asks for administrator permission; if it shows
   "Windows protected your PC", click More info > Run anyway.

Setup downloads Node.js (checked against nodejs.org's checksums) into the install
folder (C:\\OpenDentalGateway), tests your Open Dental keys, makes a key for each
app (shown once, and saved in C:\\OpenDentalGateway\\data\\NEW-APP-KEYS.txt for you
to copy), can let other office computers reach it, and starts it in the background
with Windows. It updates itself from GitHub once a day.

To change settings later, edit C:\\OpenDentalGateway\\settings.txt and run
C:\\OpenDentalGateway\\Setup.cmd. Check it: http://127.0.0.1:8787/health

Guide: https://github.com/MULLET156/opendental-claude/blob/main/docs/install-gateway-windows.md
`;

/** The Windows download's file name carries the gateway version, e.g. opendental-gateway-windows-0.8.0.zip. */
function gatewayZipName() {
  return `opendental-gateway-windows-${JSON.parse(read("package.json")).version}.zip`;
}

/** Windows download: Setup.cmd + README.txt at the top, the gateway under app/. */
function buildGatewayWindows() {
  const crlf = (b) => Buffer.from(b.toString("utf8").replace(/\r?\n/g, "\r\n"), "utf8");
  const entries = [
    { name: "Setup.cmd", data: crlf(read("gateway/windows/Setup.cmd")) },
    { name: "README.txt", data: crlf(Buffer.from(WINDOWS_README)) },
    { name: "settings.txt", data: crlf(read("gateway/windows/settings.txt")) },
    { name: "app/package.json", data: read("package.json") },
    { name: "app/LICENSE", data: read("LICENSE") },
    ...walk(path.join(ROOT, "core")).map((e) => ({ name: `app/core/${e.name}`, data: e.data })),
    ...walk(path.join(ROOT, "gateway"))
      .filter((e) => !/(^|\/)\.env$|^gateway\.config\.json$|^logs\/|^demo\//.test(e.name)) // the demo (fake data) is not part of the office install
      .map((e) => ({ name: `app/gateway/${e.name}`, data: /\.(ps1|cmd|txt)$/.test(e.name) ? crlf(e.data) : e.data })),
  ];
  return { data: zip(entries), names: entries.map((e) => e.name) };
}

/**
 * Gateway download for Linux / TrueNAS / Docker, used by the self-updating runner:
 * opendental-gateway-<version>.tar.gz with package.json, LICENSE, core/ and gateway/
 * (no demo, no Windows setup). Reproducible: fixed times and order.
 */
function buildGatewayTar() {
  const { tar } = require("../gateway/tar");
  const zlib = require("node:zlib");
  const entries = [
    { name: "package.json", data: read("package.json") },
    { name: "LICENSE", data: read("LICENSE") },
    ...walk(path.join(ROOT, "core")).map((e) => ({ name: `core/${e.name}`, data: e.data })),
    ...walk(path.join(ROOT, "gateway"))
      .filter((e) => !/(^|\/)\.env$|^gateway\.config\.json$|^logs\/|^demo\/|^windows\//.test(e.name))
      .map((e) => ({ name: `gateway/${e.name}`, data: e.data })),
  ].sort((a, b) => a.name.localeCompare(b.name));
  return { data: zlib.gzipSync(tar(entries), { level: 9 }), names: entries.map((e) => e.name) };
}

/** The connector's files the self-updater downloads: opendental-connector-<version>.tar.gz. */
function buildConnectorTar() {
  const { tar } = require("../gateway/tar");
  const version = JSON.parse(read("package.json")).version;
  const entries = [
    { name: "version.json", data: Buffer.from(JSON.stringify({ version }) + "\n") },
    { name: "server/main.js", data: read("extension/server/main.js") },
    ...CONNECTOR_CORE.map((f) => ({ name: `server/core/${f}`, data: read(`core/${f}`) })),
  ];
  return { data: zlib.gzipSync(tar(entries), { level: 9 }), names: entries.map((e) => e.name) };
}
const connectorTarName = () => `opendental-connector-${JSON.parse(read("package.json")).version}.tar.gz`;

const gatewayTarName = () => `opendental-gateway-${JSON.parse(read("package.json")).version}.tar.gz`;

if (require.main === module) {
  fs.mkdirSync(DIST, { recursive: true });
  const ext = buildExtension();
  // File names carry the version (Ryan, 2026-11-30); Claude identifies the extension by its manifest, not the name.
  const version = JSON.parse(read("package.json")).version;
  const extName = `opendental-${version}.mcpb`;
  const plugName = `opendental-${version}.plugin`;
  for (const old of fs.readdirSync(DIST)) if (/^opendental(-\d[^/]*)?\.(mcpb|plugin)$/.test(old)) fs.rmSync(path.join(DIST, old));
  fs.writeFileSync(path.join(DIST, extName), ext);
  const plug = buildPlugin();
  fs.writeFileSync(path.join(DIST, plugName), plug);
  const win = buildGatewayWindows().data;
  const winName = gatewayZipName();
  for (const old of fs.readdirSync(DIST)) if (/^opendental-gateway-windows.*\.zip$/.test(old)) fs.rmSync(path.join(DIST, old));
  fs.writeFileSync(path.join(DIST, winName), win);
  console.log(`dist/${extName}    ${(ext.length / 1024).toFixed(1)} KB`);
  console.log(`dist/${plugName}  ${(plug.length / 1024).toFixed(1)} KB`);
  console.log(`dist/${winName}  ${(win.length / 1024).toFixed(1)} KB`);
  const tgz = buildGatewayTar().data;
  const tgzName = gatewayTarName();
  for (const old of fs.readdirSync(DIST)) if (/^opendental-gateway-\d.*\.tar\.gz$/.test(old)) fs.rmSync(path.join(DIST, old));
  fs.writeFileSync(path.join(DIST, tgzName), tgz);
  console.log(`dist/${tgzName}  ${(tgz.length / 1024).toFixed(1)} KB`);
  const ctgz = buildConnectorTar().data;
  const ctgzName = connectorTarName();
  for (const old of fs.readdirSync(DIST)) if (/^opendental-connector-.*\.tar\.gz$/.test(old)) fs.rmSync(path.join(DIST, old));
  fs.writeFileSync(path.join(DIST, ctgzName), ctgz);
  console.log(`dist/${ctgzName}  ${(ctgz.length / 1024).toFixed(1)} KB`);
  // Checksums of every download (the gateway's self-updater checks its download against this).
  const crypto = require("node:crypto");
  const assets = [extName, plugName, winName, tgzName, ctgzName];
  fs.writeFileSync(path.join(DIST, "SHA256SUMS"), assets.map((n) => `${crypto.createHash("sha256").update(fs.readFileSync(path.join(DIST, n))).digest("hex")}  ${n}`).join("\n") + "\n");
  console.log("dist/SHA256SUMS");
}

module.exports = { zip, crc32, buildExtension, buildPlugin, buildGatewayWindows, gatewayZipName, buildGatewayTar, gatewayTarName, buildConnectorTar, connectorTarName };
