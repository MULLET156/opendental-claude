"use strict";
/**
 * Open Dental app gateway: request handling.
 *
 * Your own apps call this service with their own app key. It checks what that
 * app is allowed to do, calls Open Dental with the office's keys (which never
 * leave this server), removes SSNs, and writes an audit line for every request.
 *
 * Routes
 *   GET  /health                     liveness (no auth, no Open Dental call): version, "opendental" (demo|real|not-set), "stage", "fake"
 *   GET  /v1/me                      the calling app's name and permissions
 *   GET  /v1/reports                 built-in reports this app may run
 *   GET  /v1/reports/:name?from=..   run a report (params in the query string)
 *   POST /v1/reports/:name           run a report (params as JSON body)
 *   POST /v1/query  {"sql": "..."}   read-only SQL, only for apps with rawSql
 *   ANY  /v1/od/<open dental path>   pass-through to the Open Dental API,
 *                                    e.g. GET /v1/od/appointments?date=2026-11-13
 *                                    add all=true to follow paging (limit=N caps rows)
 */

const fs = require("node:fs");
const path = require("node:path");
const { planXray, DEFAULT_XRAY_PLAN_CODES } = require("../core/appointment-plan");
const { ODError, makeRedactor } = require("../core/odclient");
const { runReport, describeReports, REPORTS } = require("../core/reports");
const { findApp, allowsPath, allowsReport } = require("./config");
const { matchCaseKeys } = require("./lab-sync");
const { labReadyNote } = require("../core/lab-ready");
const { signNote, editNote, asksToSign } = require("../core/sign-note");
const { installAutoNotes } = require("../core/autonotes-install");
const { planChange } = require("../core/plan-change");
const { documentsList, documentFile } = require("../core/documents");
const { buildInsuranceTools } = require("../core/insurance-tools");

// The most rows any key may ask for in one call (#101).
const MAX_ROWS_LIMIT = 20000;

/**
 * Gateway actions (#78). plan_xray: the Dental Daysheet plans one of the office's x-ray codes
 * on that patient's upcoming appointment (TDC-Office-Plan #285). Nothing else.
 * Body: { "PatNum": 1003, "AptNum": 5001, "code": "D0274" }.
 */
const ACTIONS = {
  plan_xray: async (od, b, config) => ({
    procedure: await planXray(od, { patNum: b.PatNum, aptNum: b.AptNum, code: b.code, codes: config.xrayPlanCodes || DEFAULT_XRAY_PLAN_CODES }),
  }),
  // #100: the Lab module's one-time import matches the Hostinger tracker's case keys to
  // LabCaseNums. Read only; the sync secret stays here. Body: { "keys": ["od-…", …] } (up to 2,000).
  lab_sync_keys: async (od, b, config, env) => matchCaseKeys(od, b.keys, env.labSyncSecret),
  // #100: after staff mark a lab case Checked, the Lab module puts "Lab case ready to deliver
  // (lab)" on its seat appointment. Body: { PatNum, AptNum, LabCaseNum }. Adds the line once.
  // dental-office-suite#5 (Ryan, 2026-12-12): Smart Notes signs a visit's note on its own
  // provider's tap, after showing the final text. Body: { PatNum, ProcNum, ProvNum, login,
  // shownNote }. All checks in core/sign-note.js; the note says who signed.
  sign_note: async (od, b) => ({ signed: await signNote(od, { patNum: b.PatNum, procNum: b.ProcNum, provNum: b.ProvNum, login: b.login, shownNote: b.shownNote }) }),
  // opendental-claude#138 (Ryan, 2026-12-13): Smart Notes puts the office's reviewed "TDC …"
  // Auto Notes into Open Dental. Dry run unless { "install": true }; only adds missing ones,
  // never changes or deletes. Body: { prompts: [...], autonotes: [...], install }.
  autonotes_install: async (od, b) => ({ autonotes: await installAutoNotes(od, b) }),
  // opendental-claude#142 (Ryan, 2026-12-14): while writing the note, Smart Notes changes a
  // planned procedure's surfaces/code or removes it (e.g. a buildup that wasn't needed).
  // Planned procedures of the named patient only; read back. Body: { PatNum, ProcNum,
  // surfaces?, procCode? } or { PatNum, ProcNum, remove: true }.
  // dental-office-suite#285 (Ryan, 2026-12-14): edit a completed note from Smart Notes. A new
  // unsigned version; never signs. Body: { PatNum, ProcNum, note, shownNote }.
  edit_note: async (od, b) => ({ edited: await editNote(od, { patNum: b.PatNum, procNum: b.ProcNum, note: b.note, shownNote: b.shownNote }) }),
  plan_change: async (od, b, config) => planChange(od, b, { today: config.today }),
  // opendental-claude#147 (Ryan, 2026-12-15/16): Insurance reads a scanned insurance card.
  // Read-only. The list comes from Open Dental's API; the file from the office's images folder
  // (OD_IMAGES_DIR, read-only), only the named patient's own document.
  // #158 (Insurance; Ryan 2026-12-17): the claim note, and a sent claim back to Unsent. Same
  // checks as the connector's od_claim_set_note / od_claim_mark_resend; never sends, never money.
  claim_set_note: async (od, b) => {
    const t = buildInsuranceTools(od, { allowWrites: true }).find((x) => x.name === "od_claim_set_note");
    return { claim: (await t.run({ pat_num: b.PatNum, claim_num: b.ClaimNum, note: b.note, expect: b.expect })).results };
  },
  claim_mark_resend: async (od, b) => {
    const t = buildInsuranceTools(od, { allowWrites: true }).find((x) => x.name === "od_claim_mark_resend");
    return { claim: (await t.run({ pat_num: b.PatNum, claim_num: b.ClaimNum })).results };
  },
  documents_list: async (od, b, config) => documentsList(od, b, { imagesDir: config.imagesDir }),
  document_file: async (od, b, config) => ({ document: await documentFile(od, b, { imagesDir: config.imagesDir }) }),
  lab_ready_note: async (od, b) => ({ note: await labReadyNote(od, { patNum: b.PatNum, aptNum: b.AptNum, labCaseNum: b.LabCaseNum }) }),
};

const ERROR_STATUS = {
  bad_input: 400,
  auth: 401,
  forbidden: 403,
  not_found: 404,
  busy: 503,
  cancelled: 499,
  exists: 409,
  not_applied: 502,
  not_implemented: 501,
  too_large: 413,
  rate_limited: 429,
  unreachable: 502,
  redirect: 502,
  bad_response: 502,
  config: 500,
  not_configured: 503,
};

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// "patientNames": "initials" (Ryan, 2026-11-27): a patient is shown only as last name and
// first initial, and everything else that identifies them is left out before it leaves the gateway.
const IDENTIFYING = new Set([
  "PatNum", "Guarantor", "SuperFamily", "Birthdate", "SSN", "ChartNumber", "MedicaidID", "Preferred", "MiddleI",
  "Address", "Address2", "City", "State", "Zip", "Country", "HmPhone", "WkPhone", "WirelessPhone", "Email",
  "ICEName", "ICEPhone", "EmployerNum", "ResponsParty", "PatientName", "PatName", "GuarantorName",
]);
function initialsOnly(x, depth = 0) {
  if (depth > 50) return x;
  if (Array.isArray(x)) return x.map((v) => initialsOnly(v, depth + 1));
  if (!x || typeof x !== "object") return x;
  const out = {};
  for (const [k, v] of Object.entries(x)) {
    if (IDENTIFYING.has(k)) continue;
    if (k === "FName") out.FInitial = typeof v === "string" && v.trim() ? v.trim()[0].toUpperCase() + "." : "";
    else out[k] = initialsOnly(v, depth + 1);
  }
  return out;
}

/** The gateway's client (with any wrappers), its requests tied to `signal` (#88). */
function withSignal(od, signal) {
  const add = (o) => ({ ...(o || {}), signal });
  const w = { ...od };
  if (typeof od.request === "function") w.request = (m, p, o) => od.request(m, p, add(o));
  if (typeof od.getAll === "function") w.getAll = (p, params, o) => od.getAll(p, params, add(o));
  if (typeof od.shortQuery === "function") w.shortQuery = (sql, o) => od.shortQuery(sql, add(o));
  return w;
}

function createGateway({ config, od: baseOd, version = "dev", fake = false, stage, detect = null, now = () => Date.now(), labSyncSecret = process.env.LAB_SYNC_SECRET }) {
  const gatewayStage = stage || config.stage || "live";
  const buckets = new Map(); // app name -> { tokens, updated }
  const redactors = new Map(
    config.apps.map((a) => {
      const r = makeRedactor(a.redact);
      return [a.name, a.patientNames === "initials" ? (x) => initialsOnly(r(x)) : r];
    })
  );

  // ---------------------------------------------------------------- audit
  function audit(entry) {
    if (!config.auditLogDir) return;
    const day = new Date(now()).toISOString().slice(0, 10);
    const line = JSON.stringify({ ts: new Date(now()).toISOString(), ...entry }) + "\n";
    fs.mkdir(config.auditLogDir, { recursive: true }, () => {
      fs.appendFile(path.join(config.auditLogDir, `audit-${day}.jsonl`), line, { mode: 0o600 }, () => {});
    });
  }

  // ---------------------------------------------------------------- helpers
  function rateLimit(app) {
    const per = app.rateLimitPerMinute;
    if (!per || per <= 0) return;
    const t = now();
    const b = buckets.get(app.name) || { tokens: per, updated: t };
    b.tokens = Math.min(per, b.tokens + ((t - b.updated) / 60000) * per);
    b.updated = t;
    if (b.tokens < 1) {
      buckets.set(app.name, b);
      throw new HttpError(429, "rate_limited", `Rate limit of ${per} requests/minute reached for "${app.name}".`);
    }
    b.tokens -= 1;
    buckets.set(app.name, b);
  }

  function readBody(req, app) {
    return new Promise((resolve, reject) => {
      if (req.method === "GET" || req.method === "DELETE") {
        req.resume();
        return resolve(undefined);
      }
      const ct = String(req.headers["content-type"] || "");
      const maxBody = (app && app.maxBodyBytes) || config.maxBodyBytes;
      const tooLarge = () => new HttpError(413, "too_large", `Request body is larger than this app's limit of ${Math.round(maxBody / 1024)} KB.`);
      // Oversized uploads are read and thrown away (up to a cap) before answering,
      // so the client receives the 413 instead of a reset connection. Past the
      // cap, the connection is cut.
      const drainCap = Math.max(maxBody * 4, 16 * 1024 * 1024);
      if (Number(req.headers["content-length"] || 0) > drainCap) {
        const e = tooLarge();
        e.closeConnection = true;
        return reject(e);
      }
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on("data", (c) => {
        size += c.length;
        if (tooBig) {
          if (size > drainCap) req.destroy();
          return;
        }
        if (size > maxBody) {
          tooBig = true;
          chunks.length = 0;
        } else chunks.push(c);
      });
      req.on("end", () => {
        if (tooBig) return reject(tooLarge());
        const text = Buffer.concat(chunks).toString("utf8");
        if (!text.trim()) return resolve(undefined);
        if (!/application\/json/i.test(ct)) return reject(new HttpError(415, "bad_input", "Send the body as application/json."));
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new HttpError(400, "bad_input", "Body is not valid JSON."));
        }
      });
      req.on("error", reject);
    });
  }

  function clientIp(req) {
    const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
    const trusted = Array.isArray(config.trustProxy) ? config.trustProxy.includes(peer) : config.trustProxy;
    if (trusted) {
      // Cloudflare Tunnel sends the visitor's address in CF-Connecting-IP; most proxies use X-Forwarded-For.
      const cf = String(req.headers["cf-connecting-ip"] || "").trim();
      if (cf) return cf;
      if (req.headers["x-forwarded-for"]) return String(req.headers["x-forwarded-for"]).split(",")[0].trim();
    }
    return peer;
  }

  // Wrong keys: after 10 from one address in 10 minutes, that address waits 15 minutes.
  // (Matters once the gateway is reachable through a tunnel.)
  const failures = new Map(); // ip -> { count, first, blockedUntil }
  const FAIL_LIMIT = 10;
  const FAIL_WINDOW = 10 * 60000;
  const BLOCK_FOR = 15 * 60000;
  function checkBlocked(ip) {
    const f = failures.get(ip);
    if (f && f.blockedUntil > now()) throw new HttpError(429, "rate_limited", "Too many wrong app keys from this address. Try again later.");
  }
  function noteFailure(ip) {
    const t = now();
    let f = failures.get(ip);
    if (!f || t - f.first > FAIL_WINDOW) f = { count: 0, first: t, blockedUntil: 0 };
    f.count++;
    if (f.count >= FAIL_LIMIT) f.blockedUntil = t + BLOCK_FOR;
    failures.set(ip, f);
    if (failures.size > 10000) for (const [k, v] of failures) if (v.blockedUntil < t && t - v.first > FAIL_WINDOW) failures.delete(k);
  }

  function corsHeaders(req) {
    const origin = req.headers.origin;
    if (!origin || !config.corsOrigins.includes(origin)) return {};
    return {
      "Access-Control-Allow-Origin": origin,
      Vary: "Origin",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Max-Age": "600",
    };
  }

  function send(res, status, body, headers = {}) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...headers,
    });
    res.end(text);
  }

  function authenticate(req) {
    const h = String(req.headers.authorization || "");
    const m = h.match(/^Bearer\s+(\S+)$/i);
    const app = m ? findApp(config, m[1]) : null;
    if (!app || app.disabled) throw new HttpError(401, "auth", "Missing or invalid app key. Send: Authorization: Bearer <app key>");
    return app;
  }

  // #129: the office's own reference lists (settings, no patient data). Read whole by any key
  // that may read them, so a code past row 1,000 (TDC's own N-codes) is never "not found".
  const REFERENCE_LISTS = new Set(["/procedurecodes", "/definitions", "/autonotes", "/autonotecontrols", "/providers", "/operatories", "/medications", "/laboratories", "/labturnarounds", "/carriers"]);
  const pageLimit = (app, q, odPath = "") => {
    // #101: a key's own maxRows (e.g. the finder preset's 5,000) sets its cap, above or below
    // the gateway-wide default; keys without one get the default. Never above 20,000.
    const cap = REFERENCE_LISTS.has(odPath) ? MAX_ROWS_LIMIT : Math.min(app.maxRows || config.maxRows, MAX_ROWS_LIMIT);
    const asked = Number(q.get("limit"));
    return Number.isFinite(asked) && asked > 0 ? Math.min(asked, cap) : cap;
  };

  // ---------------------------------------------------------------- routes
  async function route(req, app, url, body, ctx) {
    // Every Open Dental request of this call ends if the module stops waiting (#88).
    const od = ctx.od || baseOd;
    const method = req.method;
    const p = url.pathname.replace(/\/+$/, "") || "/";
    const redact = redactors.get(app.name);

    if (p === "/v1/me" && method === "GET") {
      return {
        status: 200,
        body: {
          app: app.name,
          allow: app.rules.map((r) => r.source),
          actions: [...(app.actions || [])],
          reports: [...app.reports],
          rawSql: app.rawSql,
          patientNames: app.patientNames,
          rateLimitPerMinute: app.rateLimitPerMinute,
          maxBodyBytes: app.maxBodyBytes || config.maxBodyBytes,
          openDental: { mode: od.isCloud ? "cloud" : "local", requestSpacingMs: od.minIntervalMs },
        },
      };
    }

    if (p === "/v1/reports" && method === "GET") {
      let reports = describeReports().filter((r) => allowsReport(app, r.name));
      if (app.patientNames === "initials") {
        reports = reports.map((r) => ({
          ...r,
          ...(r.columns ? { columns: r.columns.filter((c) => !IDENTIFYING.has(c)).map((c) => (c === "FName" ? "FInitial" : c)) } : {}),
        }));
      }
      return { status: 200, body: { reports, ...(app.patientNames === "initials" ? { patientNames: "initials" } : {}) } };
    }

    const rm = p.match(/^\/v1\/reports\/([a-z0-9_]+)$/);
    if (rm && (method === "GET" || method === "POST")) {
      const name = rm[1];
      ctx.target = `report:${name}`;
      if (!allowsReport(app, name)) throw new HttpError(403, "forbidden", `App "${app.name}" may not run report "${name}".`);
      let params;
      if (method === "GET") {
        params = {};
        for (const [k, v] of url.searchParams) {
          if (k === "limit") continue;
          params[k] = params[k] === undefined ? v : [].concat(params[k], v);
        }
      } else {
        params = body && body.params !== undefined ? body.params : body || {};
      }
      // Office-wide defaults from the config (e.g. the hygiene code list) fill in what the app didn't send.
      const defaults = { ...((config.reportDefaults && config.reportDefaults[name]) || {}) };
      // One office-wide hygiene list for every report that takes one.
      if (config.hygieneCodes && REPORTS[name] && REPORTS[name].params.hygiene_codes && defaults.hygiene_codes === undefined) defaults.hygiene_codes = config.hygieneCodes;
      if (params && typeof params === "object" && !Array.isArray(params)) {
        for (const [k, v] of Object.entries(defaults)) if (params[k] === undefined || params[k] === null || params[k] === "") params[k] = v;
      }
      const { rows, truncated } = await runReport(od, name, params, { limit: pageLimit(app, url.searchParams) });
      ctx.rows = rows.length;
      return { status: 200, body: { report: name, count: rows.length, truncated, rows: redact(rows) } };
    }

    // Gateway actions (#78): one narrow write, checked here in full, for apps that list it.
    const am = p.match(/^\/v1\/actions\/([a-z0-9_]+)$/);
    if (am && method === "POST") {
      const name = am[1];
      ctx.target = `action:${name}`; // logged without PatNum or names
      if (!ACTIONS[name]) throw new HttpError(404, "not_found", `No gateway action "${name}".`);
      if (!app.actions || !app.actions.has(name)) throw new HttpError(403, "forbidden", `App "${app.name}" may not use action "${name}".`);
      const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
      const result = await ACTIONS[name](od, b, config, { labSyncSecret });
      return { status: 201, body: { action: name, ...result } };
    }

    if (p === "/v1/query" && method === "POST") {
      ctx.target = "query";
      if (!app.rawSql) throw new HttpError(403, "forbidden", `App "${app.name}" may not run custom SQL. Use a built-in report.`);
      const sql = body && body.sql;
      const limit = Math.min(Number(body && body.limit) || Infinity, pageLimit(app, url.searchParams));
      const { rows, truncated } = await od.shortQuery(sql, { limit });
      ctx.rows = rows.length;
      return { status: 200, body: { count: rows.length, truncated, rows: redact(rows) } };
    }

    if (p.startsWith("/v1/od/")) {
      const odPath = p.slice("/v1/od".length);
      ctx.target = odPath.replace(/\/\d+(?=\/|$)/g, "/{id}");
      if (!/^\/[A-Za-z0-9_\-/]+$/.test(odPath) || odPath.includes("//")) throw new HttpError(400, "bad_input", "Invalid Open Dental path.");
      if (/^\/queries(\/|$)/i.test(odPath)) {
        throw new HttpError(403, "forbidden", "Use POST /v1/query (rawSql apps) or /v1/reports instead of /queries.");
      }
      if (!allowsPath(app, method, odPath)) {
        throw new HttpError(403, "forbidden", `App "${app.name}" may not ${method} ${odPath}.`);
      }
      if ((method === "POST" || method === "PUT") && body !== undefined && (typeof body !== "object" || body === null)) {
        throw new HttpError(400, "bad_input", "Body must be a JSON object or array.");
      }
      // Notes are signed only through the sign_note action and its checks (dental-office-suite#5).
      if (method !== "GET" && asksToSign(body, method)) {
        throw new HttpError(403, "forbidden", "Notes are signed only through the sign_note action (the note's own provider, the text they saw). Nothing was written.");
      }
      const params = {};
      let all = false;
      for (const [k, v] of url.searchParams) {
        if (k === "all") all = v === "true" || v === "1";
        else if (k === "limit") continue;
        else params[k] = v;
      }
      if (method === "GET" && all) {
        const { rows, truncated } = await od.getAll(odPath, params, { limit: pageLimit(app, url.searchParams, odPath) });
        ctx.rows = rows.length;
        return { status: 200, body: redact(rows), headers: { "X-Row-Count": String(rows.length), "X-Truncated": String(truncated) } };
      }
      const result = await od.request(method, odPath, { params, body });
      if (Array.isArray(result)) ctx.rows = result.length;
      return { status: method === "POST" ? 201 : 200, body: redact(result) };
    }

    throw new HttpError(404, "not_found", `No route for ${method} ${p}.`);
  }

  // ---------------------------------------------------------------- handler
  const handle = async function handle(req, res) {
    const started = now();
    const cors = corsHeaders(req);
    let url;
    try {
      url = new URL(req.url, "http://gateway.local");
    } catch {
      return send(res, 400, { error: { code: "bad_input", message: "Bad URL." } }, cors);
    }

    if (req.method === "OPTIONS") {
      res.writeHead(cors["Access-Control-Allow-Origin"] ? 204 : 403, cors);
      return res.end();
    }
    if (url.pathname === "/health" && req.method === "GET") {
      // "opendental" (CONTRACT.md §1): which Open Dental this gateway reaches, detected from
      // its answers (the demo Open Dental marks every answer X-TDC-OpenDental: demo), never
      // set by hand. "stage" and "fake" follow from it for modules from before the switch.
      // Nothing here is sensitive; no Open Dental call.
      const opendental = fake ? "demo" : detect ? detect() : "not-set";
      const st = opendental === "demo" ? "design" : opendental === "real" ? "live" : gatewayStage;
      // #88: how busy the connection to Open Dental is (no paths or patients), so modules can
      // say "Open Dental is busy" instead of waiting.
      const slots = typeof baseOd.stats === "function" ? baseOd.stats() : null;
      return send(res, 200, { ok: true, service: "opendental-gateway", version, opendental, stage: st, fake: opendental === "demo", ...(slots ? { openDentalSlots: slots } : {}) }, cors);
    }

    const ctx = { target: url.pathname.replace(/\/\d+(?=\/|$)/g, "/{id}"), rows: undefined };
    let app = null;
    let status = 500;
    const ip = clientIp(req);
    try {
      checkBlocked(ip);
      try {
        app = authenticate(req);
      } catch (e) {
        noteFailure(ip);
        throw e;
      }
      rateLimit(app);
      const body = await readBody(req, app);
      // #88: when the module gives up (closes the connection), its Open Dental requests leave
      // the queue, or are cut off, so they never hold a slot for nobody.
      const gone = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) gone.abort();
      });
      ctx.od = withSignal(baseOd, gone.signal);
      const out = await route(req, app, url, body, ctx);
      status = out.status;
      send(res, out.status, out.body, { ...cors, ...(out.headers || {}) });
    } catch (e) {
      let code = "internal";
      let message = "Unexpected gateway error.";
      if (e instanceof HttpError) {
        status = e.status;
        code = e.code;
        message = e.message;
      } else if (e instanceof ODError) {
        code = e.code || "upstream";
        status = e.status && e.status >= 400 && e.status < 500 ? e.status : ERROR_STATUS[code] || 502;
        message = e.message;
      } else {
        console.error("[gateway]", e && e.stack);
      }
      if (e && e.closeConnection) {
        // Far too large to read: answer, then close without reading the rest.
        send(res, status, { error: { code, message } }, { ...cors, Connection: "close" });
        res.on("finish", () => req.destroy());
      } else {
        send(res, status, { error: { code, message } }, cors);
      }
    } finally {
      // Audit: who, what, outcome. No query values, bodies or patient data.
      audit({
        app: app ? app.name : null,
        ip: clientIp(req),
        method: req.method,
        target: ctx.target,
        status,
        rows: ctx.rows,
        ms: now() - started,
      });
    }
  };
  handle.audit = audit;
  return handle;
}

module.exports = { createGateway, HttpError, _initialsOnly: initialsOnly };
