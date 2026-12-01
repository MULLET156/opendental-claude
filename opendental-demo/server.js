#!/usr/bin/env node
"use strict";
/**
 * The shared demo Open Dental (TDC-Office-Plan CONTRACT §1, issue #42).
 * Docker image ghcr.io/mullet156/opendental-demo, or `node opendental-demo/server.js`.
 *
 * It answers like Open Dental's API Service (http://127.0.0.1:30223/api/v1/...) with one
 * invented practice: patients, appointments, treatment plans, insurance and benefits,
 * x-ray history, lab cases, providers, and two years of production, claims, payments and
 * adjustments. Nothing in it is real; nothing it does reaches a real Open Dental.
 *
 *  - Every answer carries "X-TDC-OpenDental: demo". That is how the gateway knows it's
 *    the demo (real Open Dental never sends it).
 *  - Any developer and customer key is accepted ("Authorization: ODFHIR <dev>/<cust>").
 *  - Reports: the gateway sends each report's SQL with its label
 *    (/* tdc-report:<name> v1 {params} *\/, core/reports.js). The demo answers by the label,
 *    in the real report's columns. Other SQL is refused: there is no database to run it on.
 *  - Writes work (notes, plans, priorities, procedure status, tooth chart, lab cases,
 *    commlogs) and are kept in DEMO_DATA_DIR/demo-state.json, so they survive a restart.
 *  - GET  /api/v1/tdc-demo         { demo: true, practice, today, version }
 *    POST /api/v1/tdc-demo/reset   back to the start (the Dashboard's "Reset demo data",
 *                                  through the gateway's inbox/demo-reset)
 *  - The practice moves with the calendar. Until something is written it's simply rebuilt
 *    for the new day (a full schedule today); after a write, the saved data is shifted by
 *    whole weeks instead, so weekdays line up and nothing written is lost.
 *
 * Settings: PORT (30223), HOST (127.0.0.1), DEMO_DATA_DIR (/config in Docker, else
 * ./demo-data), DEMO_TODAY (a fixed yyyy-MM-dd, for tests), TZ (the office's time zone).
 */

const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { buildOffice, addDays, localToday } = require("./fake-office");
const { createFakeApi } = require("./fake-api");
const { fakeReportRows } = require("./fake-reports");
const { parseLabel } = require("../core/reports");

let version = "dev";
try {
  version = require("../package.json").version;
} catch {}

const FORMAT = 1; // of demo-state.json; a new format starts over
const PRACTICE = "TDC Demo Dental (invented practice)";
const MAX_BODY = 1024 * 1024;
const DATE_RE = /^(\d{4}-\d{2}-\d{2})( \d{2}:\d{2}:\d{2})?$/;

const daysBetween = (a, b) => Math.round((new Date(b + "T12:00:00Z") - new Date(a + "T12:00:00Z")) / 86400000);

/** Move every real date in the office by `days` (birthdates stay). */
function shiftDates(value, days, key = "") {
  if (typeof value === "string") {
    const m = DATE_RE.exec(value);
    if (!m || m[1] < "1880-01-01" || key === "Birthdate") return value;
    return addDays(m[1], days) + (m[2] || "");
  }
  if (Array.isArray(value)) return value.map((v) => shiftDates(v, days, key));
  if (value && typeof value === "object") {
    for (const k of Object.keys(value)) value[k] = shiftDates(value[k], days, k);
  }
  return value;
}

/**
 * The demo itself, without the network: { handle(req, res), office(), reset(), flush() }.
 *   dataDir  where demo-state.json lives (null = in memory only)
 *   today    a fixed "today" (tests); else the local date, followed day by day
 */
function createDemoOpenDental({ dataDir = null, today: fixedToday = null, seed = 7, log = () => {} } = {}) {
  const stateFile = dataDir ? path.join(dataDir, "demo-state.json") : null;
  const todayNow = () => fixedToday || localToday();
  let office = null;
  let saveTimer = null;

  function fresh() {
    return buildOffice({ today: todayNow(), seed });
  }

  function load() {
    if (!stateFile) return fresh();
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      if (s && s.format === FORMAT && s.seed === seed && s.office && s.office.today) {
        log(`demo data loaded (${s.savedAt || "unknown time"})`);
        // Lists added in a newer demo (e.g. medications) start from the built-in data.
        const base = fresh();
        for (const k of Object.keys(base)) if (!(k in s.office)) s.office[k] = base[k];
        return s.office;
      }
      log("demo data from another version: starting over");
    } catch (e) {
      if (e.code !== "ENOENT") log(`demo data unreadable (${e.message}): starting over`);
    }
    return fresh();
  }

  /** Keep "today" current: whole weeks shift the data so weekdays line up. */
  function current() {
    if (!office) office = load();
    const t = todayNow();
    if (office.today !== t) {
      const diff = daysBetween(office.today, t);
      const weeks = Math.floor(diff / 7) * 7;
      if (!office.written || diff < 0 || diff > 7 * 520) {
        office = fresh(); // nothing written (or a clock gone wrong): today's practice, fresh
      } else {
        if (weeks) shiftDates(office, weeks);
        office.today = t;
      }
      save();
    }
    return office;
  }

  function writeNow() {
    if (!stateFile) return;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const tmp = `${stateFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ format: FORMAT, seed, savedAt: new Date().toISOString(), version, office }));
      fs.renameSync(tmp, stateFile);
    } catch (e) {
      log(`couldn't save demo data: ${e.message}`);
    }
  }

  function save() {
    if (!stateFile || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      writeNow();
    }, 300);
    if (saveTimer.unref) saveTimer.unref();
  }

  function flush() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    writeNow();
  }

  function reset() {
    office = fresh();
    flush();
    log("demo data reset");
    return office;
  }

  function send(res, status, body) {
    const text = JSON.stringify(body === undefined ? {} : body);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "X-TDC-OpenDental": "demo", "Cache-Control": "no-store" });
    res.end(text);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(Object.assign(new Error("Request body too large."), { status: 413 }));
          req.destroy();
        } else chunks.push(c);
      });
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        if (!text) return resolve(undefined);
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(Object.assign(new Error("The body isn't valid JSON."), { status: 400 }));
        }
      });
      req.on("error", reject);
    });
  }

  /** A report by its label: rows in the real report's columns, paged like Open Dental (1000). */
  function shortQuery(body, query) {
    const label = parseLabel(body && body.SqlCommand);
    if (!label) {
      return [400, { message: "The demo Open Dental has no database to run SQL on. It answers only the built-in TDC reports (their queries carry a tdc-report label)." }];
    }
    if (label.version !== 1) return [400, { message: `The demo Open Dental doesn't know version ${label.version} of report "${label.name}". Update the demo.` }];
    let rows;
    try {
      rows = fakeReportRows(current(), label.name, label.params).rows;
    } catch (e) {
      return [400, { message: e.message }];
    }
    const off = Math.max(0, Number(query.Offset) || 0);
    return [200, rows.slice(off, off + 1000)];
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url, "http://demo.local");
    } catch {
      return send(res, 400, { message: "Bad URL." });
    }
    try {
      const p = url.pathname.replace(/\/+$/, "");
      if (p === "" || p === "/health") return send(res, 200, { ok: true, demo: true, practice: PRACTICE, version });
      if (!p.startsWith("/api/v1/") && p !== "/api/v1") return send(res, 404, { message: "Not found. The demo Open Dental answers under /api/v1." });
      const auth = String(req.headers.authorization || "");
      if (!/^ODFHIR [^/\s]+\/[^/\s]+$/.test(auth)) return send(res, 401, { message: 'Send "Authorization: ODFHIR <developer key>/<customer key>" (the demo accepts any keys).' });

      const method = req.method;
      const body = method === "GET" || method === "DELETE" ? undefined : await readBody(req);
      const query = Object.fromEntries(url.searchParams);
      const sub = p.slice("/api/v1".length);

      if (sub === "/tdc-demo" && method === "GET") return send(res, 200, { demo: true, practice: PRACTICE, today: current().today, version });
      if (sub === "/tdc-demo/reset" && method === "POST") {
        const o = reset();
        return send(res, 200, { ok: true, today: o.today });
      }
      if (sub === "/queries/ShortQuery" && (method === "PUT" || method === "POST")) {
        const [status, out] = shortQuery(body, query);
        return send(res, status, out);
      }

      const o = current();
      const r = createFakeApi(o)({ method, path: p, query, body: body || {} }) || { status: 404, body: { message: "not found" } };
      if (method !== "GET" && (r.status || 200) < 300) {
        o.written = true;
        save();
      }
      return send(res, r.status || 200, r.body);
    } catch (e) {
      return send(res, e.status || 500, { message: e.status ? e.message : "The demo Open Dental hit a problem." });
    }
  }

  return { handle, office: current, reset, flush };
}

/** Start it on a port: { url, port, demo, close() }. */
async function startDemoOpenDental({ port = 30223, host = "127.0.0.1", ...opts } = {}) {
  const demo = createDemoOpenDental(opts);
  const server = http.createServer((req, res) => {
    demo.handle(req, res);
  });
  server.headersTimeout = 30000;
  server.requestTimeout = 120000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const actual = server.address().port;
  return {
    url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${actual}/api/v1`,
    port: actual,
    demo,
    close: () =>
      new Promise((r) => {
        demo.flush();
        server.closeAllConnections && server.closeAllConnections();
        server.close(r);
      }),
  };
}

if (require.main === module) {
  const inDocker = fs.existsSync("/.dockerenv") || fs.existsSync("/config");
  const dataDir = process.env.DEMO_DATA_DIR || (inDocker ? "/config" : path.join(process.cwd(), "demo-data"));
  startDemoOpenDental({
    port: Number(process.env.PORT || 30223),
    host: process.env.HOST || "127.0.0.1",
    dataDir,
    today: process.env.DEMO_TODAY || null,
    log: (m) => console.log(`[demo] ${m}`),
  })
    .then((d) => {
      console.log(`Demo Open Dental (INVENTED PRACTICE, no real patients) v${version} at ${d.url}; data in ${dataDir}; today ${d.demo.office().today}`);
      const stop = () => d.close().then(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    })
    .catch((e) => {
      console.error(`Demo Open Dental not started: ${e.message}`);
      process.exit(1);
    });
}

module.exports = { createDemoOpenDental, startDemoOpenDental, shiftDates };
