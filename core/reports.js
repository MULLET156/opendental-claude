"use strict";
/**
 * Named, parameterized report queries over the Open Dental database.
 *
 * Both the Claude connector (od_run_report) and the app gateway
 * (POST /v1/reports/:name) use this catalog, so apps can pull reports without
 * ever being allowed to send their own SQL.
 *
 * Parameters are validated by type before being placed in the SQL; nothing a
 * caller sends is pasted in unchecked.
 *
 * Status codes (Open Dental schema):
 *   procedurelog.ProcStatus  1 TP, 2 Complete, 6 Deleted ...
 *   claimproc.Status         1 Received, 4 Supplemental, 7 CapComplete ...
 *   appointment.AptStatus    1 Scheduled, 2 Complete, 3 UnschedList, 5 Broken, 6 Planned
 *   benefit.BenefitType      5 Limitations (annual max, frequency limits)
 *   benefit.QuantityQualifier 1 NumberOfServices, 4 Years, 5 Months
 *   benefit.TimePeriod       1 ServiceYear, 2 CalendarYear, 3 Lifetime, 5 NumberInLast12Months
 *   claim.ClaimStatus        U unsent, H hold, W waiting, S sent, R received
 */

const { ODError, validDate } = require("./odclient");

// ------------------------------------------------------------------ param types

const TYPES = {
  date: {
    describe: "yyyy-MM-dd",
    parse(v) {
      if (typeof v !== "string" || !validDate(v)) throw new Error("must be a date in yyyy-MM-dd form");
      return `'${v}'`;
    },
  },
  id: {
    describe: "positive whole number",
    parse(v) {
      const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error("must be a positive whole number");
      return String(n);
    },
  },
  int: {
    describe: "whole number",
    parse(v) {
      const n = typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : v;
      if (!Number.isSafeInteger(n)) throw new Error("must be a whole number");
      return String(n);
    },
  },
  money: {
    describe: "number",
    parse(v) {
      const n = typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
      if (typeof n !== "number" || !Number.isFinite(n)) throw new Error("must be a number");
      return String(n);
    },
  },
  codes: {
    describe: "list of procedure codes, e.g. [\"D2740\",\"D2950\"]",
    parse(v) {
      const list = Array.isArray(v) ? v : String(v).split(",");
      const clean = list.map((c) => String(c).trim()).filter(Boolean);
      if (!clean.length || clean.length > 200) throw new Error("must list 1-200 codes");
      for (const c of clean) if (!/^[A-Za-z0-9.\-]{1,15}$/.test(c)) throw new Error(`"${c}" is not a procedure code`);
      return clean.map((c) => `'${c}'`).join(",");
    },
  },
  // Issue #73: the start of procedure codes, e.g. ["D2"] or ["D60","D61"] (a letter, then up to 3 digits).
  code_prefixes: {
    describe: "list of procedure code beginnings, e.g. [\"D2\"] or [\"D60\",\"D61\"]",
    parse(v) {
      const list = Array.isArray(v) ? v : String(v).split(",");
      const clean = list.map((c) => String(c).trim().toUpperCase()).filter(Boolean);
      if (!clean.length || clean.length > 20) throw new Error("must list 1-20 code beginnings");
      for (const c of clean) if (!/^[A-Z][0-9]{0,3}$/.test(c)) throw new Error(`"${c}" is not the start of a procedure code (a letter, then up to 3 digits)`);
      return clean.map((c) => `'${c}'`).join(",");
    },
  },
  // Issue #75: Open Dental definition names, e.g. blockout types ["PRODUCTION","FILLS/EXT"].
  // Only compared in the post step, never put into SQL.
  names: {
    describe: "list of names, e.g. [\"PRODUCTION\",\"FILLS/EXT\"]",
    parse(v) {
      const list = (Array.isArray(v) ? v : String(v).split(",")).map((x) => String(x).trim()).filter(Boolean);
      if (!list.length || list.length > 20) throw new Error("must list 1-20 names");
      for (const x of list) if (!/^[A-Za-z0-9][A-Za-z0-9 /&+.-]{0,39}$/.test(x)) throw new Error(`"${x}" is not a name (letters, digits, spaces and / & + . -)`);
      return list.map((x) => `'${x}'`).join(",");
    },
  },
  ids: {
    describe: "list of positive whole numbers",
    parse(v) {
      const list = Array.isArray(v) ? v : String(v).split(",");
      if (!list.length || list.length > 500) throw new Error("must list 1-500 numbers");
      return list.map((x) => TYPES.id.parse(typeof x === "string" ? x.trim() : x)).join(",");
    },
  },
};

const enumType = (...values) => ({
  describe: values.join(" | "),
  values,
  parse(v) {
    if (!values.includes(v)) throw new Error(`must be one of ${values.join(", ")}`);
    return v;
  },
});

// Helpers to keep filters optional.
const and = (cond) => (cond ? ` AND ${cond}` : "");
const PROD = "pl.ProcFee * (pl.UnitQty + pl.BaseUnits)";

const cap = (n, max = 5000) => Math.min(Math.max(Number(n), 1), max);
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const truthy = (v) => v === true || v === 1 || v === "1" || v === "true";

/** "2026-11-16", "2026-11-16 00:00:00", a Date, or Open Dental's "0001-01-01" -> "yyyy-MM-dd" or null. */
function dateOnly(v) {
  if (v === null || v === undefined || v === "") return null;
  const s = v instanceof Date ? v.toISOString() : String(v);
  const d = s.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && d > "1880-01-01" ? d : null;
}

const APT_STATUS = { 1: "Scheduled", 2: "Complete", 3: "UnschedList", 4: "ASAP", 5: "Broken", 6: "Planned", 7: "PtNote", 8: "PtNoteCompleted" };

/**
 * Hygiene codes (Ryan, 2026-11-16): left out of "planned but not scheduled" lists and
 * of no_future_appointment's planned total. Reports take hygiene_codes; the gateway
 * config's hygieneCodes sets one office-wide list for every report that uses it.
 */
const DEFAULT_HYGIENE_CODES = [
  "D0120", "D0140", "D0150", "D0210", "D0272", "D0274", // exams and x-rays
  "D1110", "D1120", "D1206", "D1208", // prophy and fluoride
  "D4341", "D4342", "D4346", "D4355", "D4910", // scaling and root planing, debridement, perio maintenance
];

/** X-ray categories for xray_history. */
const XRAY_CATEGORIES = {
  BWX: ["D0270", "D0272", "D0273", "D0274", "D0277"],
  FMX: ["D0210"],
  PANO: ["D0330"],
};
// #157 (Insurance "Eligible now?"): the usual frequency-limited procedures. TDC takes both jaws
// (D0367); D4910 shares the cleaning limit on many plans. SRP is per quadrant (Surf).
const FREQ_CATEGORIES = {
  ...XRAY_CATEGORIES,
  PROPHY: ["D1110", "D1120", "D4910"],
  EXAM: ["D0120", "D0150", "D0180", "D0140"],
  FLUORIDE: ["D1206", "D1208"],
  SRP: ["D4341", "D4342"],
  CBCT: ["D0367"],
};
const QUADRANT_CATEGORIES = new Set(["SRP"]);
/** A list of category names from FREQ_CATEGORIES (validated; never put into SQL as given). */
const categoriesType = {
  describe: `list of ${Object.keys(FREQ_CATEGORIES).join(", ")}`,
  parse(v) {
    const list = (Array.isArray(v) ? v : String(v).split(",")).map((x) => String(x).trim().toUpperCase()).filter(Boolean);
    if (!list.length) throw new Error("must list at least one category");
    for (const x of list) if (!Object.prototype.hasOwnProperty.call(FREQ_CATEGORIES, x)) throw new Error(`"${x}" is not one of ${Object.keys(FREQ_CATEGORIES).join(", ")}`);
    return [...new Set(list)];
  },
};

// Open Dental benefit enums (benefit.QuantityQualifier, benefit.TimePeriod).
const QTY = { NumberOfServices: 1, Years: 4, Months: 5 };
const PERIOD = { None: 0, ServiceYear: 1, CalendarYear: 2, Lifetime: 3, Years: 4, NumberInLast12Months: 5 };

function addMonths(iso, n) {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}

/** Start of the benefit year containing `today`. monthRenew 0/1 = calendar year. */
function benefitYearStart(today, monthRenew, calendar) {
  const [y, m] = today.split("-").map(Number);
  const mr = calendar || !monthRenew || Number(monthRenew) <= 1 ? 1 : Number(monthRenew);
  const year = m >= mr ? y : y - 1;
  return `${year}-${String(mr).padStart(2, "0")}-01`;
}

/**
 * Turn one xray_history query row into the report row: last date, limit text,
 * next covered date and whether it's covered today (insurance frequency only).
 */
// Open Dental's claim.CorrectionType and "no date" (0001-01-01) (#158).
const CORRECTION = { 0: "Original", 1: "Replacement", 2: "Void" };
const realDate = (d) => {
  const x = dateOnly(d);
  return x && x > "1880-01-01" ? x : null;
};

/** Per patient and category: dates done, carrier, renew month, frequency benefit (xray_history, frequency_history). */
function historySql(p, cats) {
  const who = p.patients
    ? `(SELECT p0.PatNum FROM patient p0 WHERE p0.PatNum IN (${p.patients}))`
    : `(SELECT DISTINCT a0.PatNum FROM appointment a0 WHERE a0.AptDateTime >= ${p.date} AND a0.AptDateTime < DATE_ADD(${p.date}, INTERVAL 1 DAY) AND a0.AptStatus IN (1, 2))`;
  const blocks = Object.entries(cats).map(([cat, codes]) => {
    const list = codes.map((c) => `'${c}'`).join(",");
    const inGroup = codes.map((c) => `LOCATE('${c}', cg.ProcCodes) > 0`).join(" OR ");
    const freqWhere = `b.BenefitType = 5 AND b.QuantityQualifier IN (1, 4, 5)
      AND (b.CodeNum IN (SELECT pc2.CodeNum FROM procedurecode pc2 WHERE pc2.ProcCode IN (${list}))
        OR b.CodeGroupNum IN (SELECT cg.CodeGroupNum FROM codegroup cg WHERE ${inGroup}))`;
    const day = QUADRANT_CATEGORIES.has(cat) ? "CONCAT(DATE(pl.ProcDate), IF(pl.Surf <> '', CONCAT('@', pl.Surf), ''))" : "DATE(pl.ProcDate)";
    return `SELECT ps.PatNum, p.LName, p.FName, '${cat}' AS Category,
  (SELECT GROUP_CONCAT(DISTINCT ${day} ORDER BY pl.ProcDate DESC SEPARATOR ',') FROM procedurelog pl JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
    WHERE pl.PatNum = ps.PatNum AND pl.ProcStatus IN (2, 3, 4) AND pc.ProcCode IN (${list}) AND pl.ProcDate >= DATE_SUB(CURDATE(), INTERVAL 10 YEAR)) AS Dates,
  ca.CarrierName AS Carrier, ip.MonthRenew,
  ${benefitPick(FREQ_VALUE, freqWhere, "bf")} AS Frequency,
  CURDATE() AS AsOf
FROM ${who} ps
JOIN patient p ON p.PatNum = ps.PatNum
LEFT JOIN patplan pp ON pp.PatNum = ps.PatNum AND pp.Ordinal = 1
LEFT JOIN inssub isub ON isub.InsSubNum = pp.InsSubNum
LEFT JOIN insplan ip ON ip.PlanNum = isub.PlanNum
LEFT JOIN carrier ca ON ca.CarrierNum = ip.CarrierNum
${benefitOverrides(FREQ_VALUE, freqWhere, "bf")}`;
  });
  return `SELECT * FROM (\n${blocks.join("\nUNION ALL\n")}\n) x ORDER BY x.LName, x.FName, x.PatNum, FIELD(x.Category, ${Object.keys(cats).map((c) => `'${c}'`).join(", ")}) LIMIT ${cap(p.limit)}`;
}

function xrayRow(r) {
  const today = dateOnly(r.AsOf) || new Date().toISOString().slice(0, 10);
  const raw = String(r.Dates || "").split(",").filter(Boolean);
  const dates = [...new Set(raw.map(dateOnly).filter(Boolean))].sort().reverse();
  // SRP (#157): dates come as YYYY-MM-DD@Quadrant; the last date per quadrant.
  const byQuad = {};
  for (const x of raw) {
    const [d, q] = String(x).split("@");
    const day = dateOnly(d);
    if (q && day && (!byQuad[q] || day > byQuad[q])) byQuad[q] = day;
  }
  const last = dates[0] || null;
  const yearAgo = addMonths(today, -12);
  const countLast12 = dates.filter((d) => d > yearAgo && d <= today).length;
  const out = {
    PatNum: r.PatNum,
    LName: r.LName,
    FName: r.FName,
    Category: r.Category,
    LastDate: last,
    Dates: dates.slice(0, 12),
    ...(Object.keys(byQuad).length ? { ByQuadrant: byQuad } : {}),
    CountLast12Months: countLast12,
    Carrier: r.Carrier || null,
    Limit: null,
    NextCovered: null,
    CoveredNow: null,
    AsOf: today,
  };
  if (!r.Carrier) {
    out.Limit = "No insurance on file";
    return out;
  }
  const f = String(r.Frequency || "").split("|").map(Number);
  if (f.length < 3 || f.some((x) => !Number.isFinite(x))) {
    out.Limit = "No frequency limit on file";
    return out;
  }
  const [qty, qual, period] = f;
  const n = Math.max(1, qty || 1);
  let next = today;
  if (qual === QTY.Months || qual === QTY.Years) {
    const months = qual === QTY.Months ? n : n * 12;
    out.Limit = qual === QTY.Months ? `1 per ${n} months` : `1 per ${n} year${n === 1 ? "" : "s"}`;
    if (last) next = addMonths(last, months);
  } else if (qual === QTY.NumberOfServices) {
    if (period === PERIOD.NumberInLast12Months) {
      out.Limit = `${n} per 12 months`;
      const recent = dates.filter((d) => d > yearAgo && d <= today);
      if (recent.length >= n) next = addMonths(recent[n - 1], 12);
    } else if (period === PERIOD.Lifetime) {
      out.Limit = `${n} per lifetime`;
      if (dates.length >= n) next = null;
    } else {
      const calendar = period === PERIOD.CalendarYear;
      out.Limit = `${n} per ${calendar ? "calendar" : "benefit"} year`;
      const start = benefitYearStart(today, r.MonthRenew, calendar);
      if (dates.filter((d) => d >= start && d <= today).length >= n) next = addMonths(start, 12);
    }
  } else {
    out.Limit = "No frequency limit on file";
    return out;
  }
  out.NextCovered = next;
  out.CoveredNow = next !== null && next <= today;
  return out;
}

// ------------------------------------------------------------------ catalog

/**
 * Unscheduled treatment (issue #66): what unscheduled_treatment, unscheduled_by_patient and
 * unscheduled_totals all count, so the list, the patient rows and the totals always agree.
 */
// 'D2','D60' (checked by the code_prefixes type) → pc.ProcCode LIKE 'D2%' OR pc.ProcCode LIKE 'D60%'
const prefixLike = (list) => list.split(",").map((q) => `pc.ProcCode LIKE '${q.slice(1, -1)}%'`).join(" OR ");

function unscheduledFromWhere(p) {
  return `FROM procedurelog pl
JOIN patient p ON p.PatNum = pl.PatNum
JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
LEFT JOIN provider pr ON pr.ProvNum = pl.ProvNum
LEFT JOIN definition d ON d.DefNum = pl.Priority
WHERE pl.ProcStatus = 1 AND p.PatStatus = 0
  AND NOT EXISTS (SELECT 1 FROM appointment a WHERE a.AptNum = pl.AptNum AND a.AptStatus = 1 AND a.AptDateTime >= CURDATE())${and(p.include_hygiene !== "true" && `pc.ProcCode NOT IN (${p.hygiene_codes})`)}${and(p.provider && `pl.ProvNum = ${p.provider}`)}${and(p.codes && `pc.ProcCode IN (${p.codes})`)}${and(p.code_prefixes && `(${prefixLike(p.code_prefixes)})`)}${and(p.min_fee && `${PROD} >= ${p.min_fee}`)}${and(p.patients && `pl.PatNum IN (${p.patients})`)}${and(p.planned_from && `pl.DateTP >= ${p.planned_from}`)}`;
}

const UNSCHEDULED_FILTERS = {
  provider: { type: "id" },
  codes: { type: "codes" },
  code_prefixes: { type: "code_prefixes" },
  min_fee: { type: "money" },
  min_total: { type: "money" },
  hygiene_codes: { type: "codes", default: DEFAULT_HYGIENE_CODES },
  include_hygiene: { type: enumType("true", "false"), default: "false" },
  patients: { type: "ids" },
  // #122: only treatment planned on or after this day (Ryan: most treatment needs to be
  // planned within a year, otherwise it's likely out of date).
  planned_from: { type: "date" },
};

// Hygiene recall types and visit codes (#80); constants, never caller input.
const HYGIENE_RECALL_TYPES = ["Prophy", "Child Prophy", "Perio"].map((t) => `'${t}'`).join(",");
const REAPPOINT_CODE_LIST = ["D1110", "D1120", "D4346", "D4910"];
const REAPPOINT_CODES = REAPPOINT_CODE_LIST.map((c) => `'${c}'`).join(",");
const numbers = (r, keys) => Object.fromEntries(keys.map((k) => [k, Number(r[k] || 0)]));

/**
 * next_openings (#75): free time inside production/filling blockouts, and in hygienists'
 * scheduled hours, from rows of blockouts (B), appointments (A) and hygienist hours (H).
 */
function nextOpenings(rows, p) {
  const mins = (t) => {
    const m = /(\d{1,2}):(\d{2})/.exec(String(t || "").replace(/^.*[ T]/, ""));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const now = rows.length ? String(rows[0].Now_ || "") : "";
  const today = now.slice(0, 10);
  const nowMin = mins(now.slice(11)) ?? 0;
  const key = (r) => `${dateOnly(r.D)}|${Number(r.Op)}`;
  const busy = new Map();
  const blocked = new Map();
  for (const r of rows) {
    if (!Number(r.Op)) continue;
    const s = mins(r.S), e = mins(r.E);
    if (s === null || e === null || e <= s) continue;
    if (r.T === "A") busy.set(key(r), [...(busy.get(key(r)) || []), [s, e]]);
    if (r.T === "B") blocked.set(key(r), [...(blocked.get(key(r)) || []), [s, e]]);
  }
  const minus = (pieces, cuts) => {
    for (const [cs, ce] of cuts) pieces = pieces.flatMap(([ps, pe]) => [...(cs > ps ? [[ps, Math.min(pe, cs)]] : []), ...(ce < pe ? [[Math.max(ps, ce), pe]] : [])]).filter(([a, b]) => b > a);
    return pieces;
  };
  const prod = new Set((p.production_types || []).map((x) => String(x).toUpperCase()));
  const fill = new Set((p.filling_types || []).map((x) => String(x).toUpperCase()));
  const out = [];
  for (const r of rows) {
    const date = dateOnly(r.D);
    const op = Number(r.Op);
    let s = mins(r.S), e = mins(r.E);
    if (!op || !date || s === null || e === null || e <= s || (today && date < today)) continue;
    let kind = null, min = Number(p.block_minutes) || 30, cuts = busy.get(key(r)) || [];
    if (r.T === "B") {
      const t = String(r.BlockType || "").toUpperCase();
      kind = prod.has(t) ? "production" : fill.has(t) ? "filling" : null;
    } else if (r.T === "H") {
      kind = "hygiene";
      min = Number(p.hygiene_minutes) || 60;
      cuts = [...cuts, ...(blocked.get(key(r)) || [])];
    }
    if (!kind) continue;
    if (date === today) s = Math.max(s, Math.ceil(nowMin / 5) * 5);
    for (const [ps, pe] of minus([[s, e]], cuts)) {
      if (pe - ps >= min) out.push({ Kind: kind, Date: date, Start: hhmm(ps), End: hhmm(pe), Minutes: pe - ps, OpNum: op, ProvNum: Number(r.ProvNum) || null });
    }
  }
  const order = { production: 0, filling: 1, hygiene: 2 };
  out.sort((a, b) => order[a.Kind] - order[b.Kind] || a.Date.localeCompare(b.Date) || a.Start.localeCompare(b.Start) || a.OpNum - b.OpNum);
  const n = Math.min(Math.max(Number(p.count) || 3, 1), 50);
  const seen = {};
  return out.filter((x) => (seen[x.Kind] = (seen[x.Kind] || 0) + 1) <= n);
}

/*
 * Benefit lookups (#87). A benefit belongs to a plan (PlanNum) or overrides it for one patient
 * (PatPlanNum); the patient's own wins, then the lowest BenefitNum. benefit.PatPlanNum has no
 * index in Open Dental, so "PlanNum = … OR PatPlanNum = …" per patient read the whole table
 * each time (about 50 s for TDC's 2,567 primary plans). Instead: the overrides once, grouped
 * (benefitOverrides, joined on pp.PatPlanNum), then the plan's own benefit by its index.
 */
const benefitOverrides = (value, where, alias) =>
  `LEFT JOIN (SELECT b.PatPlanNum, SUBSTRING_INDEX(GROUP_CONCAT(${value} ORDER BY b.BenefitNum SEPARATOR '~'), '~', 1) AS V
    FROM benefit b WHERE b.PatPlanNum > 0 AND ${where} GROUP BY b.PatPlanNum) ${alias} ON ${alias}.PatPlanNum = pp.PatPlanNum`;
const benefitPick = (value, where, alias) =>
  `COALESCE(${alias}.V, (SELECT ${value} FROM benefit b WHERE b.PlanNum = ip.PlanNum AND ${where} ORDER BY b.PatPlanNum DESC, b.BenefitNum LIMIT 1))`;
const ANNUAL_MAX_WHERE = "b.BenefitType = 5 AND b.CovCatNum = 0 AND b.CodeNum = 0 AND b.MonetaryAmt > 0 AND b.QuantityQualifier = 0 AND b.TimePeriod IN (1, 2) AND b.CoverageLevel <> 2";
const FREQ_VALUE = "CONCAT_WS('|', b.Quantity, b.QuantityQualifier, b.TimePeriod)";

/** insurance_remaining without its order and limit (also counted by finder_counts). */
// CoverageChanged (#157, Insurance "Ready for the visit"): when the primary coverage last changed:
// the patient's plan link added or edited, the subscriber's coverage (dates, edit) or the plan.
const insuranceRemainingBase = (p) => `SELECT t.PatNum, t.LName, t.FName, t.Carrier, t.GroupName, t.BenefitYearStart, t.AnnualMax,
  (SELECT ROUND(IFNULL(SUM(CASE WHEN cp.Status = 0 THEN cp.InsPayEst ELSE cp.InsPayAmt END), 0), 2) FROM claimproc cp
    WHERE cp.PatNum = t.PatNum AND cp.InsSubNum = t.InsSubNum AND cp.Status IN (0, 1, 3, 4, 9)
      AND cp.ProcDate >= t.BenefitYearStart AND cp.ProcDate < DATE_ADD(t.BenefitYearStart, INTERVAL 1 YEAR)) AS Used,
  t.LastVerified, t.CoverageChanged, t.AsOf
FROM (SELECT pp.PatNum, p.LName, p.FName, pp.InsSubNum, ca.CarrierName AS Carrier, ip.GroupName,
    NULLIF(GREATEST(IFNULL(pp.SecDateTEntry, '0001-01-01'), IFNULL(pp.SecDateTEdit, '0001-01-01'),
      IFNULL(isub.DateEffective, '0001-01-01'), IFNULL(isub.SecDateTEdit, '0001-01-01'), IFNULL(ip.SecDateTEdit, '0001-01-01')), '0001-01-01') AS CoverageChanged,
    CASE WHEN ip.MonthRenew IN (0, 1) THEN MAKEDATE(YEAR(CURDATE()), 1)
         WHEN ip.MonthRenew <= MONTH(CURDATE()) THEN STR_TO_DATE(CONCAT(YEAR(CURDATE()), '-', ip.MonthRenew, '-01'), '%Y-%m-%d')
         ELSE STR_TO_DATE(CONCAT(YEAR(CURDATE()) - 1, '-', ip.MonthRenew, '-01'), '%Y-%m-%d') END AS BenefitYearStart,
    ${benefitPick("b.MonetaryAmt", ANNUAL_MAX_WHERE, "bo")} AS AnnualMax,
    NULLIF(GREATEST(
      IFNULL((SELECT DATE(MAX(iv.DateLastVerified)) FROM insverify iv WHERE iv.FKey = pp.PatPlanNum AND iv.VerifyType = 2), '0001-01-01'),
      IFNULL((SELECT DATE(MAX(iv.DateLastVerified)) FROM insverify iv WHERE iv.FKey = ip.PlanNum AND iv.VerifyType = 1), '0001-01-01')), '0001-01-01') AS LastVerified,
    CURDATE() AS AsOf
  FROM patplan pp
  JOIN patient p ON p.PatNum = pp.PatNum
  JOIN inssub isub ON isub.InsSubNum = pp.InsSubNum
  JOIN insplan ip ON ip.PlanNum = isub.PlanNum
  JOIN carrier ca ON ca.CarrierNum = ip.CarrierNum
  ${benefitOverrides("b.MonetaryAmt", ANNUAL_MAX_WHERE, "bo")}
  WHERE pp.Ordinal = 1 AND p.PatStatus = 0${and(p.patients && `pp.PatNum IN (${p.patients})`)}${and(p.carrier && `ip.CarrierNum = ${p.carrier}`)}) t`;

/** Time-clock seconds per day per employee (staff_hours, staff_hours_by_employee): D, Emp, Secs. */
const clockTime = (p) => `SELECT DATE(ce.TimeDisplayed1) AS D, ce.EmployeeNum AS Emp,
    TIMESTAMPDIFF(SECOND, ce.TimeDisplayed1, ce.TimeDisplayed2) + TIME_TO_SEC(IF(ce.AdjustIsOverridden, ce.Adjust, ce.AdjustAuto)) AS Secs
  FROM clockevent ce
  WHERE ce.ClockStatus IN (0, 1) AND ce.TimeDisplayed2 > ce.TimeDisplayed1
    AND ce.TimeDisplayed1 >= ${p.from} AND ce.TimeDisplayed1 < DATE_ADD(${p.to}, INTERVAL 1 DAY)
  UNION ALL
  SELECT DATE(ta.TimeEntry), ta.EmployeeNum, TIME_TO_SEC(ta.RegHours) + TIME_TO_SEC(ta.OTimeHours)
  FROM timeadjust ta
  WHERE ta.TimeEntry >= ${p.from} AND ta.TimeEntry < DATE_ADD(${p.to}, INTERVAL 1 DAY)`;

/*
 * New patients' referral source (#82, #95): the first "referred from" (RefType 1). Never a
 * patient's or a private person's name: "Patient referral", "Other person"; only sources (blank
 * first name, e.g. WORD OF MOUTH) and referring doctors are named; none recorded is "Unknown".
 */
const NP_SOURCE_JOIN = `LEFT JOIN refattach ra ON ra.RefAttachNum = (SELECT ra2.RefAttachNum FROM refattach ra2
    WHERE ra2.PatNum = p.PatNum AND ra2.RefType = 1 ORDER BY ra2.ItemOrder, ra2.RefAttachNum LIMIT 1)
  LEFT JOIN referral r ON r.ReferralNum = ra.ReferralNum`;
const NP_SOURCE = `CASE WHEN r.ReferralNum IS NULL THEN 'Unknown'
      WHEN r.PatNum > 0 THEN 'Patient referral'
      WHEN r.IsDoctor = 1 THEN TRIM(CONCAT(r.FName, ' ', r.LName))
      WHEN TRIM(r.FName) = '' AND TRIM(r.LName) <> '' THEN TRIM(r.LName)
      ELSE 'Other person' END`;
const unq = (d) => String(d).replace(/^'|'$/g, ""); // a checked date param without its quotes
/** First days of each month from `from` to `to` (YYYY-MM-01), at most 36. */
function monthsBetween(from, to) {
  const out = [];
  let [y, m] = unq(from).split("-").map(Number);
  const [ty, tm] = unq(to).split("-").map(Number);
  while ((y < ty || (y === ty && m <= tm)) && out.length < 36) {
    out.push(`${y}-${String(m).padStart(2, "0")}-01`);
    m++;
    if (m > 12) (m = 1), y++;
  }
  return out;
}

/** One provider's goal row (daysheet_goals, goals_by_day): hourly goal x scheduled hours. */
function goalRow(r) {
  const hourly = round2(Number(r.HourlyGoal || 0));
  const hours = round2(Number(r.Secs || 0) / 3600);
  return {
    ProvNum: Number(r.ProvNum),
    Provider: r.Provider,
    IsHygienist: truthy(r.IsHygienist),
    HourlyGoal: hourly,
    Hours: hours,
    Goal: round2(hourly * hours),
    ScheduledProduction: round2(Number(r.ScheduledProduction || 0)),
  };
}

const REPORTS = {
  production_by_provider: {
    category: "production",
    columns: ["ProvNum", "GrossProduction", "ProcCount"],
    description: "Gross production (completed procedures) per provider for a date range.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true }, clinic: { type: "id" } },
    sql: (p) => `SELECT pl.ProvNum, ROUND(SUM(${PROD}), 2) AS GrossProduction, COUNT(*) AS ProcCount
FROM procedurelog pl
WHERE pl.ProcStatus = 2 AND pl.ProcDate BETWEEN ${p.from} AND ${p.to}${and(p.clinic && `pl.ClinicNum = ${p.clinic}`)}
GROUP BY pl.ProvNum ORDER BY GrossProduction DESC`,
  },

  production_by_day: {
    category: "production",
    columns: ["ProcDate", "GrossProduction", "ProcCount"],
    description: "Gross production per day for a date range (optionally one provider).",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true }, provider: { type: "id" }, clinic: { type: "id" } },
    sql: (p) => `SELECT pl.ProcDate, ROUND(SUM(${PROD}), 2) AS GrossProduction, COUNT(*) AS ProcCount
FROM procedurelog pl
WHERE pl.ProcStatus = 2 AND pl.ProcDate BETWEEN ${p.from} AND ${p.to}${and(p.provider && `pl.ProvNum = ${p.provider}`)}${and(p.clinic && `pl.ClinicNum = ${p.clinic}`)}
GROUP BY pl.ProcDate ORDER BY pl.ProcDate`,
  },

  production_by_code: {
    category: "production",
    columns: ["ProcCode", "Descript", "Qty", "Production"],
    description: "What drove production: completed procedures by code, highest first.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true }, limit: { type: "int", default: 25 } },
    sql: (p) => `SELECT pc.ProcCode, pc.Descript, COUNT(*) AS Qty, ROUND(SUM(${PROD}), 2) AS Production
FROM procedurelog pl JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
WHERE pl.ProcStatus = 2 AND pl.ProcDate BETWEEN ${p.from} AND ${p.to}
GROUP BY pc.ProcCode, pc.Descript ORDER BY Production DESC LIMIT ${Math.min(Math.max(Number(p.limit), 1), 500)}`,
  },

  // #111: Practice Numbers' health scorecard, collection rate by month and rolling 90 days.
  net_production_by_month: {
    category: "production",
    description:
      "Per month (yyyy-MM) from 'from' to 'to' (at most 36 months): Gross production (completed procedures), Adjustments (discounts negative, by adjustment date), WriteOffs (insurance write-offs by procedure date, as writeoffs_by_provider) and Net = Gross + Adjustments - WriteOffs. Every month in the range gets a row (zeros when nothing happened). Totals only.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    columns: ["Month", "Gross", "Adjustments", "WriteOffs", "Net"],
    check: (p) => {
      const [fy, fm] = unq(p.from).split("-").map(Number), [ty, tm] = unq(p.to).split("-").map(Number);
      if ((ty - fy) * 12 + (tm - fm) + 1 > 36) throw new Error("at most 36 months");
    },
    sql: (p) => `SELECT m.Month, ROUND(SUM(m.G), 2) AS Gross, ROUND(SUM(m.A), 2) AS Adjustments, ROUND(SUM(m.W), 2) AS WriteOffs
FROM (SELECT DATE_FORMAT(pl.ProcDate, '%Y-%m') AS Month, SUM(${PROD}) AS G, 0 AS A, 0 AS W FROM procedurelog pl
    WHERE pl.ProcStatus = 2 AND pl.ProcDate BETWEEN ${p.from} AND ${p.to} GROUP BY DATE_FORMAT(pl.ProcDate, '%Y-%m')
  UNION ALL SELECT DATE_FORMAT(a.AdjDate, '%Y-%m'), 0, SUM(a.AdjAmt), 0 FROM adjustment a
    WHERE a.AdjDate BETWEEN ${p.from} AND ${p.to} GROUP BY DATE_FORMAT(a.AdjDate, '%Y-%m')
  UNION ALL SELECT DATE_FORMAT(cp.ProcDate, '%Y-%m'), 0, 0, SUM(cp.WriteOff) FROM claimproc cp
    WHERE cp.Status IN (1, 4, 7) AND cp.ProcDate BETWEEN ${p.from} AND ${p.to} GROUP BY DATE_FORMAT(cp.ProcDate, '%Y-%m')) m
GROUP BY m.Month ORDER BY m.Month`,
    post: (rows, p) => {
      const got = new Map(rows.map((r) => [String(r.Month), r]));
      return monthsBetween(p.from, p.to).map((ms) => {
        const r = got.get(ms.slice(0, 7)) || {};
        const g = round2(Number(r.Gross || 0)), a = round2(Number(r.Adjustments || 0)), w = round2(Number(r.WriteOffs || 0));
        return { Month: ms.slice(0, 7), Gross: g, Adjustments: a, WriteOffs: w, Net: round2(g + a - w) };
      });
    },
  },

  production_by_month: {
    category: "production",
    description: "Gross production per month (yyyy-MM) and provider, for trend charts. Covers whole days from 'from' to 'to'.",
    columns: ["Month", "ProvNum", "GrossProduction", "ProcCount"],
    params: { from: { type: "date", required: true }, to: { type: "date", required: true }, provider: { type: "id" }, clinic: { type: "id" } },
    sql: (p) => `SELECT DATE_FORMAT(pl.ProcDate, '%Y-%m') AS Month, pl.ProvNum, ROUND(SUM(${PROD}), 2) AS GrossProduction, COUNT(*) AS ProcCount
FROM procedurelog pl
WHERE pl.ProcStatus = 2 AND pl.ProcDate BETWEEN ${p.from} AND ${p.to}${and(p.provider && `pl.ProvNum = ${p.provider}`)}${and(p.clinic && `pl.ClinicNum = ${p.clinic}`)}
GROUP BY DATE_FORMAT(pl.ProcDate, '%Y-%m'), pl.ProvNum ORDER BY Month, pl.ProvNum`,
  },

  // Treatment Planner (#163): the office's own diagnosis habits per code, counts only.
  dx_by_code: {
    category: "treatment",
    columns: ["ProcCode", "DxDefNum", "DxName", "Count"],
    description:
      "How often each diagnosis (Open Dental's Diagnosis list) was used with each procedure code: planned (by date planned) or completed (by date done) in the last `months` months (default 24), only pairs used at least `min` times (default 3). Counts only: no patients, no dates. Most-used first within each code.",
    params: { months: { type: "int", default: 24 }, min: { type: "int", default: 3 } },
    sql: (p) => {
      const months = Math.min(Math.max(Number(p.months) || 24, 1), 120);
      const min = Math.min(Math.max(Number(p.min) || 3, 1), 1000);
      return `SELECT pc.ProcCode, pl.Dx AS DxDefNum, d.ItemName AS DxName, COUNT(*) AS Count
FROM procedurelog pl JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum JOIN definition d ON d.DefNum = pl.Dx
WHERE pl.Dx > 0 AND ((pl.ProcStatus = 2 AND pl.ProcDate >= DATE_SUB(CURDATE(), INTERVAL ${months} MONTH)) OR (pl.ProcStatus = 1 AND pl.DateTP >= DATE_SUB(CURDATE(), INTERVAL ${months} MONTH)))
GROUP BY pc.ProcCode, pl.Dx, d.ItemName HAVING COUNT(*) >= ${min} ORDER BY pc.ProcCode, Count DESC, pl.Dx`;
    },
  },

  procedure_counts: {
    category: "production",
    columns: ["ProcDate", "ProcCode", "Descript", "Qty"],
    description:
      "Count of completed procedures for specific codes in a date range, by day. Useful for supply usage (e.g. crowns milled per week).",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true }, codes: { type: "codes", required: true } },
    sql: (p) => `SELECT pl.ProcDate, pc.ProcCode, pc.Descript, COUNT(*) AS Qty
FROM procedurelog pl JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
WHERE pl.ProcStatus = 2 AND pl.ProcDate BETWEEN ${p.from} AND ${p.to} AND pc.ProcCode IN (${p.codes})
GROUP BY pl.ProcDate, pc.ProcCode, pc.Descript ORDER BY pl.ProcDate, pc.ProcCode`,
  },

  adjustments_by_provider: {
    category: "production",
    columns: ["ProvNum", "Adjustments", "AdjCount"],
    description: "Adjustments (discounts are negative) per provider for a date range.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    sql: (p) => `SELECT a.ProvNum, ROUND(SUM(a.AdjAmt), 2) AS Adjustments, COUNT(*) AS AdjCount
FROM adjustment a WHERE a.AdjDate BETWEEN ${p.from} AND ${p.to} GROUP BY a.ProvNum`,
  },

  writeoffs_by_provider: {
    category: "production",
    columns: ["ProvNum", "WriteOffs"],
    description: "Insurance write-offs per provider. basis=procedure dates by procedure date (default), payment by payment date.",
    params: {
      from: { type: "date", required: true },
      to: { type: "date", required: true },
      basis: { type: enumType("procedure", "payment"), default: "procedure" },
    },
    sql: (p) => `SELECT cp.ProvNum, ROUND(SUM(cp.WriteOff), 2) AS WriteOffs
FROM claimproc cp
WHERE cp.Status IN (1, 4, 7) AND ${p.basis === "payment" ? "cp.DateCP" : "cp.ProcDate"} BETWEEN ${p.from} AND ${p.to}
GROUP BY cp.ProvNum`,
  },

  patient_payments_by_provider: {
    category: "collections",
    columns: ["ProvNum", "PatientPayments", "SplitCount"],
    description: "Patient payments (pay splits) per provider by payment date.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    sql: (p) => `SELECT ps.ProvNum, ROUND(SUM(ps.SplitAmt), 2) AS PatientPayments, COUNT(*) AS SplitCount
FROM paysplit ps WHERE ps.DatePay BETWEEN ${p.from} AND ${p.to} GROUP BY ps.ProvNum`,
  },

  insurance_payments_by_provider: {
    category: "collections",
    columns: ["ProvNum", "InsurancePayments"],
    description: "Insurance payments per provider by payment date.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    sql: (p) => `SELECT cp.ProvNum, ROUND(SUM(cp.InsPayAmt), 2) AS InsurancePayments
FROM claimproc cp WHERE cp.Status IN (1, 4, 7) AND cp.DateCP BETWEEN ${p.from} AND ${p.to} GROUP BY cp.ProvNum`,
  },

  collections_by_month: {
    category: "collections",
    description: "Patient and insurance payments per month (yyyy-MM) by payment date, office-wide, for trend charts.",
    columns: ["Month", "PatientPayments", "InsurancePayments", "TotalCollections"],
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    sql: (p) => `SELECT x.Month, ROUND(SUM(x.Pat), 2) AS PatientPayments, ROUND(SUM(x.Ins), 2) AS InsurancePayments, ROUND(SUM(x.Pat + x.Ins), 2) AS TotalCollections
FROM (
SELECT DATE_FORMAT(ps.DatePay, '%Y-%m') AS Month, ps.SplitAmt AS Pat, 0 AS Ins FROM paysplit ps WHERE ps.DatePay BETWEEN ${p.from} AND ${p.to}
UNION ALL
SELECT DATE_FORMAT(cp.DateCP, '%Y-%m') AS Month, 0 AS Pat, cp.InsPayAmt AS Ins FROM claimproc cp WHERE cp.Status IN (1, 4, 7) AND cp.DateCP BETWEEN ${p.from} AND ${p.to}
) x GROUP BY x.Month ORDER BY x.Month`,
  },

  scheduled_production: {
    category: "schedule",
    columns: ["AptDate", "ProvNum", "Appointments", "ScheduledProduction"],
    description: "Scheduled production per day and provider (procedures attached to scheduled appointments).",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    sql: (p) => `SELECT DATE(ap.AptDateTime) AS AptDate, ap.ProvNum, COUNT(DISTINCT ap.AptNum) AS Appointments,
  ROUND(SUM(${PROD}), 2) AS ScheduledProduction
FROM appointment ap JOIN procedurelog pl ON pl.AptNum = ap.AptNum AND pl.ProcStatus IN (1, 2)
WHERE ap.AptStatus = 1 AND DATE(ap.AptDateTime) BETWEEN ${p.from} AND ${p.to}
GROUP BY DATE(ap.AptDateTime), ap.ProvNum ORDER BY AptDate, ap.ProvNum`,
  },

  new_patients: {
    category: "production",
    columns: ["NewPatients"],
    description: "Count of new patients (first visit) in a date range.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    sql: (p) => `SELECT COUNT(*) AS NewPatients FROM patient p
WHERE p.DateFirstVisit BETWEEN ${p.from} AND ${p.to} AND p.PatStatus IN (0, 2)`,
  },

  ar_aging: {
    category: "billing",
    columns: ["PatNum", "LName", "FName", "Bal_0_30", "Bal_31_60", "Bal_61_90", "BalOver90", "InsEst", "BalTotal", "PatPortion"],
    description: "A/R aging by guarantor (largest balances first), or one family with guarantor=PatNum. Uses Open Dental's stored aging.",
    params: { guarantor: { type: "id" }, min_balance: { type: "money" }, limit: { type: "int", default: 200 } },
    sql: (p) => `SELECT p.PatNum, p.LName, p.FName, p.Bal_0_30, p.Bal_31_60, p.Bal_61_90, p.BalOver90,
  p.InsEst, p.BalTotal, ROUND(p.BalTotal - p.InsEst, 2) AS PatPortion
FROM patient p
WHERE p.Guarantor = p.PatNum AND p.BalTotal <> 0 AND p.PatStatus <> 4${and(p.guarantor && `p.PatNum = ${p.guarantor}`)}${and(p.min_balance && `p.BalTotal >= ${p.min_balance}`)}
ORDER BY p.BalTotal DESC LIMIT ${Math.min(Math.max(Number(p.limit), 1), 5000)}`,
  },

  ar_aging_totals: {
    category: "billing",
    columns: ["Bal_0_30", "Bal_31_60", "Bal_61_90", "BalOver90", "InsEst", "BalTotal", "CreditBalances"],
    description: "Office-wide A/R aging bucket totals.",
    params: {},
    sql: () => `SELECT ROUND(SUM(p.Bal_0_30), 2) AS Bal_0_30, ROUND(SUM(p.Bal_31_60), 2) AS Bal_31_60,
  ROUND(SUM(p.Bal_61_90), 2) AS Bal_61_90, ROUND(SUM(p.BalOver90), 2) AS BalOver90,
  ROUND(SUM(p.InsEst), 2) AS InsEst, ROUND(SUM(p.BalTotal), 2) AS BalTotal,
  ROUND(SUM(CASE WHEN p.BalTotal < 0 THEN p.BalTotal ELSE 0 END), 2) AS CreditBalances
FROM patient p WHERE p.Guarantor = p.PatNum AND p.PatStatus <> 4`,
  },

  outstanding_claims: {
    category: "billing",
    columns: ["ClaimNum", "PatNum", "LName", "FName", "CarrierName", "DateService", "DateSent", "DaysOut", "ClaimFee", "InsPayEst", "ClaimType"],
    description: "Insurance claims sent but not received, oldest first. min_days filters by days since sent.",
    params: { min_days: { type: "int", default: 0 }, limit: { type: "int", default: 300 } },
    sql: (p) => `SELECT c.ClaimNum, c.PatNum, p.LName, p.FName, ca.CarrierName, c.DateService, c.DateSent,
  DATEDIFF(CURDATE(), c.DateSent) AS DaysOut, c.ClaimFee, c.InsPayEst, c.ClaimType
FROM claim c
JOIN patient p ON p.PatNum = c.PatNum
JOIN insplan ip ON ip.PlanNum = c.PlanNum
JOIN carrier ca ON ca.CarrierNum = ip.CarrierNum
WHERE c.ClaimStatus = 'S' AND c.ClaimType IN ('P', 'S') AND DATEDIFF(CURDATE(), c.DateSent) >= ${p.min_days}
ORDER BY DaysOut DESC LIMIT ${Math.min(Math.max(Number(p.limit), 1), 5000)}`,
  },

  // #158 (Insurance; Ryan 2026-12-17: denied or unpaid claims, why, and a suggested fix).
  claims_followup: {
    category: "billing",
    description:
      "Claims to follow up (#158), one row per claim. Kind \"unpaid\": sent and not received for at least unpaid_days (default 30). Kind \"zero\" / \"short\": received in the last received_days (default 60) and paid $0, or less than estimated. With the claim note, the reason underpaid, correction type, attachment flags and count, and how many procedures have EOB remarks. Open Dental's API has no ERA/835 data; at TDC no ERAs reach Open Dental.",
    params: { unpaid_days: { type: "int", default: 30 }, received_days: { type: "int", default: 60 }, patients: { type: "ids" }, limit: { type: "int", default: 1000 } },
    columns: ["Kind", "ClaimNum", "PatNum", "LName", "FName", "CarrierName", "ClaimType", "DateService", "DateSent", "DateReceived", "DaysOut", "ClaimFee", "InsPayEst", "InsPayAmt", "Short", "ClaimNote", "ReasonUnderPaid", "CorrectionType", "AttachedFlags", "Attachments", "ProcsWithRemarks", "AsOf"],
    sql: (p) => `SELECT CASE WHEN c.ClaimStatus = 'S' THEN 'unpaid' WHEN c.InsPayAmt <= 0 THEN 'zero' ELSE 'short' END AS Kind,
  c.ClaimNum, c.PatNum, p.LName, p.FName, ca.CarrierName, c.ClaimType, c.DateService, c.DateSent, c.DateReceived,
  DATEDIFF(CURDATE(), c.DateSent) AS DaysOut, c.ClaimFee, c.InsPayEst, c.InsPayAmt, ROUND(c.InsPayEst - c.InsPayAmt, 2) AS Short,
  LEFT(c.ClaimNote, 1000) AS ClaimNote, LEFT(c.ReasonUnderPaid, 1000) AS ReasonUnderPaid, c.CorrectionType, c.AttachedFlags,
  (SELECT COUNT(*) FROM claimattach a WHERE a.ClaimNum = c.ClaimNum) AS Attachments,
  (SELECT COUNT(*) FROM claimproc cp WHERE cp.ClaimNum = c.ClaimNum AND cp.Remarks <> '') AS ProcsWithRemarks,
  CURDATE() AS AsOf
FROM claim c
JOIN patient p ON p.PatNum = c.PatNum
LEFT JOIN insplan ip ON ip.PlanNum = c.PlanNum
LEFT JOIN carrier ca ON ca.CarrierNum = ip.CarrierNum
WHERE c.ClaimType IN ('P', 'S')${and(p.patients && `c.PatNum IN (${p.patients})`)}
  AND ((c.ClaimStatus = 'S' AND DATEDIFF(CURDATE(), c.DateSent) >= ${p.unpaid_days})
    OR (c.ClaimStatus = 'R' AND c.DateReceived >= DATE_SUB(CURDATE(), INTERVAL ${p.received_days} DAY) AND c.InsPayAmt < c.InsPayEst))
ORDER BY FIELD(Kind, 'zero', 'short', 'unpaid'), c.DateService, c.ClaimNum LIMIT ${cap(p.limit)}`,
    post: (rows) => rows.map((r) => ({ ...r, DateService: dateOnly(r.DateService), DateSent: realDate(r.DateSent), DateReceived: realDate(r.DateReceived), DaysOut: r.Kind === "unpaid" ? Number(r.DaysOut) : null, ClaimFee: round2(r.ClaimFee), InsPayEst: round2(r.InsPayEst), InsPayAmt: round2(r.InsPayAmt), Short: round2(r.Short), CorrectionType: CORRECTION[Number(r.CorrectionType)] || String(r.CorrectionType ?? ""), Attachments: Number(r.Attachments), ProcsWithRemarks: Number(r.ProcsWithRemarks), AsOf: dateOnly(r.AsOf) })),
  },

  claim_detail: {
    category: "billing",
    description:
      "One claim in detail (#158), checked against the patient: one row per procedure with code, tooth, surface, fee billed, estimate, paid, write-off, the EOB remarks Open Dental stored, the procedure's latest note and the latest group note covering it (at TDC the visit note is a group note; for a narrative), the last time the same code was done before, and the patient's last perio chart and BWX/FMX/PANO dates before the service date. Claim-level fields (status, carrier, dates, claim note, reason underpaid, correction type, attachments) are on every row. No ERA/835 denial codes: Open Dental's API doesn't have them.",
    params: { claim: { type: "id", required: true }, patient: { type: "id", required: true } },
    columns: ["ClaimNum", "PatNum", "ClaimStatus", "ClaimType", "CarrierName", "DateService", "DateSent", "DateReceived", "ClaimNote", "ReasonUnderPaid", "CorrectionType", "AttachedFlags", "Attachments", "ProcNum", "ProcCode", "Descript", "ToothNum", "Surf", "FeeBilled", "InsPayEst", "InsPayAmt", "WriteOff", "Remarks", "ProcNote", "GroupNote", "PrevSameCode", "LastPerioChart", "LastBWX", "LastFMX", "LastPANO"],
    sql: (p) => {
      const last = (codes) => `(SELECT MAX(DATE(x.ProcDate)) FROM procedurelog x JOIN procedurecode xc ON xc.CodeNum = x.CodeNum
    WHERE x.PatNum = c.PatNum AND x.ProcStatus IN (2, 3, 4) AND x.ProcDate <= c.DateService AND xc.ProcCode IN (${codes.map((k) => `'${k}'`).join(",")}))`;
      return `SELECT c.ClaimNum, c.PatNum, c.ClaimStatus, c.ClaimType, ca.CarrierName, c.DateService, c.DateSent, c.DateReceived,
  LEFT(c.ClaimNote, 2000) AS ClaimNote, LEFT(c.ReasonUnderPaid, 2000) AS ReasonUnderPaid, c.CorrectionType, c.AttachedFlags,
  (SELECT COUNT(*) FROM claimattach a WHERE a.ClaimNum = c.ClaimNum) AS Attachments,
  cp.ProcNum, pc.ProcCode, pc.Descript, pl.ToothNum, pl.Surf, cp.FeeBilled, cp.InsPayEst, cp.InsPayAmt, cp.WriteOff, LEFT(cp.Remarks, 1000) AS Remarks,
  (SELECT LEFT(n.Note, 2000) FROM procnote n WHERE n.ProcNum = cp.ProcNum ORDER BY n.ProcNoteNum DESC LIMIT 1) AS ProcNote,
  (SELECT LEFT(n.Note, 4000) FROM procgroupitem g JOIN procnote n ON n.ProcNum = g.GroupNum WHERE g.ProcNum = cp.ProcNum ORDER BY n.ProcNoteNum DESC LIMIT 1) AS GroupNote,
  (SELECT MAX(DATE(x.ProcDate)) FROM procedurelog x WHERE x.PatNum = c.PatNum AND x.CodeNum = pl.CodeNum AND x.ProcStatus IN (2, 3, 4) AND x.ProcDate < pl.ProcDate) AS PrevSameCode,
  (SELECT MAX(pe.ExamDate) FROM perioexam pe WHERE pe.PatNum = c.PatNum AND pe.ExamDate <= c.DateService) AS LastPerioChart,
  ${last(XRAY_CATEGORIES.BWX)} AS LastBWX, ${last(XRAY_CATEGORIES.FMX)} AS LastFMX, ${last(XRAY_CATEGORIES.PANO)} AS LastPANO
FROM claim c
JOIN claimproc cp ON cp.ClaimNum = c.ClaimNum AND cp.ProcNum > 0
JOIN procedurelog pl ON pl.ProcNum = cp.ProcNum
JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
LEFT JOIN insplan ip ON ip.PlanNum = c.PlanNum
LEFT JOIN carrier ca ON ca.CarrierNum = ip.CarrierNum
WHERE c.ClaimNum = ${p.claim} AND c.PatNum = ${p.patient}
ORDER BY cp.LineNumber, cp.ClaimProcNum LIMIT 100`;
    },
    post: (rows) => rows.map((r) => ({ ...r, DateService: dateOnly(r.DateService), DateSent: realDate(r.DateSent), DateReceived: realDate(r.DateReceived), CorrectionType: CORRECTION[Number(r.CorrectionType)] || String(r.CorrectionType ?? ""), Attachments: Number(r.Attachments), FeeBilled: round2(r.FeeBilled), InsPayEst: round2(r.InsPayEst), InsPayAmt: round2(r.InsPayAmt), WriteOff: round2(r.WriteOff), PrevSameCode: dateOnly(r.PrevSameCode), LastPerioChart: realDate(r.LastPerioChart), LastBWX: dateOnly(r.LastBWX), LastFMX: dateOnly(r.LastFMX), LastPANO: dateOnly(r.LastPANO) })),
  },

  preauths: {
    category: "billing",
    description: "Pre-authorizations (#158): claims of type PreAuth since from (default a year ago), with status, dates, fee, the estimate the insurer sent back, and the codes.",
    params: { from: { type: "date" }, patients: { type: "ids" }, limit: { type: "int", default: 1000 } },
    columns: ["ClaimNum", "PatNum", "LName", "FName", "CarrierName", "ClaimStatus", "DateService", "DateSent", "DateReceived", "ClaimFee", "InsPayEst", "Codes", "AsOf"],
    sql: (p) => `SELECT c.ClaimNum, c.PatNum, p.LName, p.FName, ca.CarrierName, c.ClaimStatus, c.DateService, c.DateSent, c.DateReceived, c.ClaimFee, c.InsPayEst,
  (SELECT GROUP_CONCAT(pc.ProcCode ORDER BY cp.LineNumber SEPARATOR ',') FROM claimproc cp JOIN procedurelog pl ON pl.ProcNum = cp.ProcNum JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum WHERE cp.ClaimNum = c.ClaimNum) AS Codes,
  CURDATE() AS AsOf
FROM claim c
JOIN patient p ON p.PatNum = c.PatNum
LEFT JOIN insplan ip ON ip.PlanNum = c.PlanNum
LEFT JOIN carrier ca ON ca.CarrierNum = ip.CarrierNum
WHERE c.ClaimType = 'PreAuth' AND c.DateService >= ${p.from || "DATE_SUB(CURDATE(), INTERVAL 1 YEAR)"}${and(p.patients && `c.PatNum IN (${p.patients})`)}
ORDER BY c.DateService DESC, c.ClaimNum LIMIT ${cap(p.limit)}`,
    post: (rows) => rows.map((r) => ({ ...r, DateService: dateOnly(r.DateService), DateSent: realDate(r.DateSent), DateReceived: realDate(r.DateReceived), ClaimFee: round2(r.ClaimFee), InsPayEst: round2(r.InsPayEst), Codes: r.Codes ? String(r.Codes).split(",") : [], AsOf: dateOnly(r.AsOf) })),
  },

  unsent_claims: {
    category: "billing",
    columns: ["ClaimNum", "PatNum", "LName", "FName", "CarrierName", "DateService", "ClaimStatus", "ClaimFee", "ClaimType"],
    description: "Claims unsent, waiting to send, or on hold.",
    params: {},
    sql: () => `SELECT c.ClaimNum, c.PatNum, p.LName, p.FName, ca.CarrierName, c.DateService, c.ClaimStatus, c.ClaimFee, c.ClaimType
FROM claim c
JOIN patient p ON p.PatNum = c.PatNum
JOIN insplan ip ON ip.PlanNum = c.PlanNum
JOIN carrier ca ON ca.CarrierNum = ip.CarrierNum
WHERE c.ClaimStatus IN ('U', 'W', 'H') ORDER BY c.DateService LIMIT 1000`,
  },

  recall_overdue: {
    category: "patients",
    description: "Active patients whose recall is past due and not scheduled. patients (ids, up to 500) limits it to those patients, for a complete answer about a short list.",
    // #132: patients, like finder_patients and insurance_remaining.
    params: { limit: { type: "int", default: 200 }, patients: { type: "ids" } },
    sql: (p) => `SELECT r.PatNum, p.LName, p.FName, rt.Description AS RecallType, r.DateDue,
  p.HmPhone, p.WirelessPhone, p.Email
FROM recall r
JOIN recalltype rt ON rt.RecallTypeNum = r.RecallTypeNum
JOIN patient p ON p.PatNum = r.PatNum
WHERE r.DateDue < CURDATE() AND r.DateDue > '0001-01-01' AND r.DateScheduled = '0001-01-01'
  AND r.IsDisabled = 0 AND p.PatStatus = 0${and(p.patients && `r.PatNum IN (${p.patients})`)}
ORDER BY r.DateDue LIMIT ${Math.min(Math.max(Number(p.limit), 1), 5000)}`,
  },

  // Issue #87: the Treatment Finder's quick-pick counts in one row, so a page load never pages
  // through thousands of rows just to count them. Same rules as the lists they open.
  finder_counts: {
    category: "patients",
    description:
      "Counts for the Treatment Finder's quick picks, one row: NoFuture (active patients seen before, with no scheduled appointment from today on; as no_future_appointment), RecallOverdue (active patients with a recall past due and not scheduled; as recall_overdue), BenefitsLeft (active patients whose primary plan has an annual maximum with some left this benefit year; as insurance_remaining). Counts only.",
    params: {},
    columns: ["NoFuture", "RecallOverdue", "BenefitsLeft", "AsOf"],
    sql: () => `SELECT
  (SELECT COUNT(*) FROM patient p WHERE p.PatStatus = 0
    AND NOT EXISTS (SELECT 1 FROM appointment a WHERE a.PatNum = p.PatNum AND a.AptStatus = 1 AND a.AptDateTime >= CURDATE())
    AND EXISTS (SELECT 1 FROM appointment a WHERE a.PatNum = p.PatNum AND a.AptStatus = 2)) AS NoFuture,
  (SELECT COUNT(DISTINCT r.PatNum) FROM recall r JOIN patient p ON p.PatNum = r.PatNum
    WHERE r.DateDue < CURDATE() AND r.DateDue > '0001-01-01' AND r.DateScheduled = '0001-01-01' AND r.IsDisabled = 0 AND p.PatStatus = 0) AS RecallOverdue,
  (SELECT COUNT(*) FROM (${insuranceRemainingBase({})}) q WHERE q.AnnualMax IS NOT NULL AND q.AnnualMax - q.Used > 0) AS BenefitsLeft,
  CURDATE() AS AsOf`,
    post: (rows) => rows.map((r) => ({ NoFuture: Number(r.NoFuture || 0), RecallOverdue: Number(r.RecallOverdue || 0), BenefitsLeft: Number(r.BenefitsLeft || 0), AsOf: dateOnly(r.AsOf) })),
  },

  // Issue #80 (Practice Numbers, Hygiene page): counts only, no names.
  recall_totals: {
    category: "patients",
    description:
      "Hygiene recall counts as of today (recall types Prophy, Child Prophy, Perio; a patient's earliest due date counts): active patients with a recall, how many are due or overdue, how many of those have a future appointment, and how many are overdue by more than 6 months. Only patients seen (any completed procedure) in the last seen_within_months months, default 18, the usual 'active patient'; 0 counts every active patient, including those gone for years. Counts only.",
    params: { seen_within_months: { type: "int", default: 18 } },
    columns: ["AsOf", "PatientsWithRecall", "DueOrOverdue", "DueWithAppointment", "DueWithoutAppointment", "OverdueOver6Months", "WithFutureAppointment"],
    sql: (p) => `SELECT CURDATE() AS AsOf, COUNT(*) AS PatientsWithRecall,
  SUM(x.Due <= CURDATE()) AS DueOrOverdue,
  SUM(x.Due <= CURDATE() AND x.Booked) AS DueWithAppointment,
  SUM(x.Due <= CURDATE() AND NOT x.Booked) AS DueWithoutAppointment,
  SUM(x.Due < DATE_SUB(CURDATE(), INTERVAL 6 MONTH)) AS OverdueOver6Months,
  SUM(x.Booked) AS WithFutureAppointment
FROM (SELECT r.PatNum, MIN(r.DateDue) AS Due,
    EXISTS(SELECT 1 FROM appointment a WHERE a.PatNum = r.PatNum AND a.AptStatus = 1 AND a.AptDateTime >= CURDATE()) AS Booked
  FROM recall r
  JOIN recalltype rt ON rt.RecallTypeNum = r.RecallTypeNum
  JOIN patient p ON p.PatNum = r.PatNum
  WHERE rt.Description IN (${HYGIENE_RECALL_TYPES}) AND r.IsDisabled = 0 AND r.DateDue > '0001-01-01' AND p.PatStatus = 0${and(
    Number(p.seen_within_months) > 0 &&
      `EXISTS (SELECT 1 FROM procedurelog s WHERE s.PatNum = r.PatNum AND s.ProcStatus = 2 AND s.ProcDate >= DATE_SUB(CURDATE(), INTERVAL ${Math.min(Number(p.seen_within_months), 240)} MONTH))`,
  )}
  GROUP BY r.PatNum) x`,
    post: (rows) => rows.map((r) => ({ ...r, AsOf: dateOnly(r.AsOf), ...numbers(r, ["PatientsWithRecall", "DueOrOverdue", "DueWithAppointment", "DueWithoutAppointment", "OverdueOver6Months", "WithFutureAppointment"]) })),
  },

  reappointment_rate: {
    category: "patients",
    description:
      "Hygiene visits completed from 'from' to 'to' (a patient's day with D1110, D1120, D4346 or D4910 complete) and how many of those patients left with a future hygiene appointment: one made by the end of that visit day, after it, with one of those codes on it. Counts only.",
    // #111: by=month gives one row per month of hygiene visits (Month instead of From/To).
    params: { from: { type: "date", required: true }, to: { type: "date", required: true }, by: { type: enumType("total", "month"), default: "total" } },
    columns: ["From", "To", "HygieneVisits", "Reappointed", "ReappointmentRate"],
    columnsFor: (p) => (p.by === "month" ? ["Month", "HygieneVisits", "Reappointed", "ReappointmentRate"] : null),
    sql: (p) => `SELECT ${p.by === "month" ? "DATE_FORMAT(v.D, '%Y-%m') AS Month" : `${p.from} AS FromDate, ${p.to} AS ToDate`}, COUNT(*) AS HygieneVisits,
  SUM(EXISTS(SELECT 1 FROM appointment a JOIN procedurelog pl2 ON pl2.AptNum = a.AptNum
      JOIN procedurecode pc2 ON pc2.CodeNum = pl2.CodeNum AND pc2.ProcCode IN (${REAPPOINT_CODES})
    WHERE a.PatNum = v.PatNum AND a.AptStatus IN (1, 2, 3, 5) AND a.AptDateTime >= DATE_ADD(v.D, INTERVAL 1 DAY)
      AND a.SecDateTEntry < DATE_ADD(v.D, INTERVAL 1 DAY))) AS Reappointed
FROM (SELECT DISTINCT pl.PatNum, pl.ProcDate AS D FROM procedurelog pl
  JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
  WHERE pl.ProcStatus = 2 AND pl.ProcDate BETWEEN ${p.from} AND ${p.to} AND pc.ProcCode IN (${REAPPOINT_CODES})) v${p.by === "month" ? "\nGROUP BY DATE_FORMAT(v.D, '%Y-%m') ORDER BY Month" : ""}`,
    post: (rows, p) =>
      rows.map((r) => {
        const visits = Number(r.HygieneVisits || 0);
        const back = Number(r.Reappointed || 0);
        const rate = visits ? Math.round((back / visits) * 1000) / 10 : null;
        if (p && p.by === "month") return { Month: String(r.Month), HygieneVisits: visits, Reappointed: back, ReappointmentRate: rate };
        return { From: dateOnly(r.FromDate), To: dateOnly(r.ToDate), HygieneVisits: visits, Reappointed: back, ReappointmentRate: rate };
      }),
  },

  patient_recall: {
    category: "patients",
    description: "One patient's recall types and due dates.",
    params: { patient: { type: "id", required: true } },
    sql: (p) => `SELECT r.PatNum, rt.Description AS RecallType, r.DateDue, r.DateScheduled, r.IsDisabled
FROM recall r JOIN recalltype rt ON rt.RecallTypeNum = r.RecallTypeNum WHERE r.PatNum = ${p.patient}`,
  },

  patient_treatment_plan: {
    category: "patients",
    description: "One patient's treatment-planned procedures (AptNum 0 = not yet scheduled).",
    params: { patient: { type: "id", required: true } },
    sql: (p) => `SELECT pl.ProcNum, pc.ProcCode, pc.Descript, pl.ToothNum, pl.Surf,
  ROUND(${PROD}, 2) AS Fee, pl.ProvNum, pl.AptNum, pl.ProcDate
FROM procedurelog pl JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
WHERE pl.PatNum = ${p.patient} AND pl.ProcStatus = 1 ORDER BY pl.ProcDate`,
  },

  lab_cases_open: {
    category: "lab",
    description:
      "Open lab cases (not yet checked) with lab, patient, dates and the linked seat appointment. Status is not_sent, at_lab or received_not_checked; overdue = past due and not received; seat_risk = seat appointment within days_ahead days and case not received.",
    params: { lab: { type: "id" }, days_ahead: { type: "int", default: 7 }, limit: { type: "int", default: 500 } },
    sql: (p) => `SELECT lc.LabCaseNum, lc.PatNum, p.LName, p.FName, l.Description AS Lab, lc.ProvNum,
  lc.DateTimeCreated, lc.DateTimeSent, lc.DateTimeDue, lc.DateTimeRecd, lc.AptNum, a.AptDateTime AS SeatAppt, a.AptStatus,
  CASE WHEN lc.DateTimeSent < '1880-01-01' THEN 'not_sent'
       WHEN lc.DateTimeRecd < '1880-01-01' THEN 'at_lab'
       ELSE 'received_not_checked' END AS Status,
  (lc.DateTimeRecd < '1880-01-01' AND lc.DateTimeDue > '1880-01-01' AND lc.DateTimeDue < NOW()) AS Overdue,
  (lc.DateTimeRecd < '1880-01-01' AND a.AptStatus = 1 AND a.AptDateTime < DATE_ADD(NOW(), INTERVAL ${Math.min(Math.max(Number(p.days_ahead), 0), 365)} DAY)) AS SeatRisk,
  lc.Instructions
FROM labcase lc
JOIN patient p ON p.PatNum = lc.PatNum
LEFT JOIN laboratory l ON l.LaboratoryNum = lc.LaboratoryNum
LEFT JOIN appointment a ON a.AptNum = lc.AptNum
WHERE lc.DateTimeChecked < '1880-01-01'${and(p.lab && `lc.LaboratoryNum = ${p.lab}`)}
ORDER BY (lc.DateTimeDue < '1880-01-01'), lc.DateTimeDue LIMIT ${Math.min(Math.max(Number(p.limit), 1), 5000)}`,
  },

  lab_turnaround: {
    category: "lab",
    description: "Actual lab turnaround per lab (days from sent to received) for cases sent in a date range.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    sql: (p) => `SELECT l.Description AS Lab, COUNT(*) AS Cases,
  ROUND(AVG(DATEDIFF(lc.DateTimeRecd, lc.DateTimeSent)), 1) AS AvgDays,
  MAX(DATEDIFF(lc.DateTimeRecd, lc.DateTimeSent)) AS MaxDays,
  SUM(lc.DateTimeDue > '1880-01-01' AND lc.DateTimeRecd > lc.DateTimeDue) AS ReturnedLate
FROM labcase lc JOIN laboratory l ON l.LaboratoryNum = lc.LaboratoryNum
WHERE lc.DateTimeSent > '1880-01-01' AND lc.DateTimeRecd > '1880-01-01'
  AND DATE(lc.DateTimeSent) BETWEEN ${p.from} AND ${p.to}
GROUP BY l.Description ORDER BY AvgDays DESC`,
  },

  lab_cases_unreceived_completed: {
    category: "lab",
    description:
      "Cleanup list: lab cases never marked received although their linked appointment is Complete. Optional cutoff skips appointments on or after that date. Use count_only for the total.",
    params: { before: { type: "date" }, count_only: { type: enumType("true", "false"), default: "false" }, limit: { type: "int", default: 1000 } },
    sql: (p) =>
      p.count_only === "true"
        ? `SELECT COUNT(*) AS Cases, SUM(lc.DateTimeSent < '1880-01-01') AS NeverSent,
  MIN(DATE(a.AptDateTime)) AS EarliestAppt, MAX(DATE(a.AptDateTime)) AS LatestAppt
FROM labcase lc JOIN appointment a ON a.AptNum = lc.AptNum
WHERE lc.DateTimeRecd < '1880-01-01' AND a.AptStatus = 2${and(p.before && `a.AptDateTime < ${p.before}`)}`
        : `SELECT lc.LabCaseNum, lc.PatNum, DATE(a.AptDateTime) AS ApptDate, lc.AptNum,
  (lc.DateTimeSent < '1880-01-01') AS NeverSent, l.Description AS Lab
FROM labcase lc JOIN appointment a ON a.AptNum = lc.AptNum
LEFT JOIN laboratory l ON l.LaboratoryNum = lc.LaboratoryNum
WHERE lc.DateTimeRecd < '1880-01-01' AND a.AptStatus = 2${and(p.before && `a.AptDateTime < ${p.before}`)}
ORDER BY a.AptDateTime, lc.LabCaseNum LIMIT ${Math.min(Math.max(Number(p.limit), 1), 5000)}`,
  },

  lab_cases_received_on_appointment_date: {
    category: "lab",
    description:
      "Lab cases whose received date equals their linked Complete appointment's date and time (e.g. cases marked received by the cleanup tool). Optional cutoff keeps appointments before that date. Use count_only for the total.",
    params: { before: { type: "date" }, count_only: { type: enumType("true", "false"), default: "false" }, limit: { type: "int", default: 1000 } },
    sql: (p) =>
      p.count_only === "true"
        ? `SELECT COUNT(*) AS Cases, MIN(DATE(a.AptDateTime)) AS EarliestAppt, MAX(DATE(a.AptDateTime)) AS LatestAppt
FROM labcase lc JOIN appointment a ON a.AptNum = lc.AptNum
WHERE lc.DateTimeRecd = a.AptDateTime AND a.AptStatus = 2${and(p.before && `a.AptDateTime < ${p.before}`)}`
        : `SELECT lc.LabCaseNum, lc.PatNum, lc.AptNum, a.AptDateTime AS ApptDateTime, lc.DateTimeRecd, l.Description AS Lab
FROM labcase lc JOIN appointment a ON a.AptNum = lc.AptNum
LEFT JOIN laboratory l ON l.LaboratoryNum = lc.LaboratoryNum
WHERE lc.DateTimeRecd = a.AptDateTime AND a.AptStatus = 2${and(p.before && `a.AptDateTime < ${p.before}`)}
ORDER BY a.AptDateTime, lc.LabCaseNum LIMIT ${Math.min(Math.max(Number(p.limit), 1), 5000)}`,
  },

  lab_cases_for_sync: {
    category: "lab",
    description:
      "Lab cases for the lab-tracker sync and the Lab module's board: created on or after 'since', still open or checked within the last keep_days days. Cancelled = 1 when the instructions start with CANCELLED. Instructions: the case's instructions text (first 2,000 characters). Returns the patient's first initial, last name and PatNum (the PatNum goes to the tracker only when sendPatNum is on), never DOB or chart number.",
    params: { since: { type: "date", required: true }, keep_days: { type: "int", default: 30 }, limit: { type: "int", default: 2000 } },
    sql: (p) => `SELECT lc.LabCaseNum, lc.PatNum, LEFT(TRIM(p.FName), 1) AS FirstInitial, TRIM(p.LName) AS LastName,
  lc.LaboratoryNum, l.Description AS Lab, pr.Abbr AS Provider,
  lc.DateTimeCreated, lc.DateTimeSent, lc.DateTimeDue, lc.DateTimeRecd, lc.DateTimeChecked,
  lc.AptNum, a.AptDateTime AS SeatAppt, a.AptStatus AS SeatStatus,
  (LEFT(LTRIM(lc.Instructions), 9) = 'CANCELLED') AS Cancelled,
  LEFT(lc.Instructions, 2000) AS Instructions
FROM labcase lc
JOIN patient p ON p.PatNum = lc.PatNum
LEFT JOIN laboratory l ON l.LaboratoryNum = lc.LaboratoryNum
LEFT JOIN provider pr ON pr.ProvNum = lc.ProvNum
LEFT JOIN appointment a ON a.AptNum = lc.AptNum
WHERE lc.DateTimeCreated >= ${p.since}
  AND (lc.DateTimeChecked < '1880-01-01' OR lc.DateTimeChecked >= DATE_SUB(CURDATE(), INTERVAL ${Math.min(Math.max(Number(p.keep_days), 0), 365)} DAY))
ORDER BY lc.DateTimeCreated, lc.LabCaseNum LIMIT ${Math.min(Math.max(Number(p.limit), 1), 5000)}`,
    // #105: Cancelled is 1 when the instructions start with "CANCELLED" (how the Lab module and
    // staff cancel a case; Open Dental never deletes one).
    // #119: Instructions (first 2,000 characters): staff type the case type there ("crown #3 A2
    // emax") and the Lab module sorts cases by it. The Hostinger sync never sends it.
    post: (rows) => rows.map((r) => ({ ...r, Cancelled: Number(r.Cancelled) === 1 ? 1 : 0, Instructions: r.Instructions == null ? "" : String(r.Instructions) })),
  },

  // #100: the gateway's lab_sync_keys action pages through these to match the old lab sync's
  // case keys. Numbers only.
  lab_case_numbers: {
    category: "lab",
    description: "Every lab case's LabCaseNum, in order, after 'after' (for paging). Numbers only; used by the gateway to match the lab tracker sync's case keys.",
    params: { after: { type: "int", default: 0 }, limit: { type: "int", default: 5000 } },
    columns: ["LabCaseNum"],
    sql: (p) => `SELECT lc.LabCaseNum FROM labcase lc WHERE lc.LabCaseNum > ${Math.max(Number(p.after) || 0, 0)} ORDER BY lc.LabCaseNum LIMIT ${Math.min(Math.max(Number(p.limit) || 5000, 1), 5000)}`,
    post: (rows) => rows.map((r) => ({ LabCaseNum: Number(r.LabCaseNum) })),
  },

  // ---------------------------------------------------------------- TDC Office reports
  // Each lists its output `columns`; `post` runs after the query (here and in the
  // demo gateway) to add values that are clearer in code than in SQL.

  unscheduled_treatment: {
    category: "treatment",
    description:
      "Treatment-planned procedures that are not on a scheduled (future) appointment, for active patients, one row per procedure. Hygiene codes are left out unless include_hygiene=true; hygiene_codes sets that list. codes or code_prefixes (e.g. D2 = restorative) keep only those procedures. min_fee filters single procedures, min_total filters patients by their unscheduled total. Dx is the procedure's diagnosis (Open Dental's Diagnosis list; empty when none, #155). Stops at limit (truncated: true): for whole-office lists use unscheduled_by_patient, for totals unscheduled_totals.",
    params: {
      provider: { type: "id" },
      codes: { type: "codes" },
      code_prefixes: { type: "code_prefixes" },
      min_fee: { type: "money" },
      min_total: { type: "money" },
      hygiene_codes: { type: "codes", default: DEFAULT_HYGIENE_CODES },
      include_hygiene: { type: enumType("true", "false"), default: "false" },
      patients: { type: "ids" },
      limit: { type: "int", default: 2000 },
    },
    columns: ["PatNum", "LName", "FName", "ProcNum", "ProcCode", "Descript", "ToothNum", "Surf", "Dx", "Fee", "DateTP", "Priority", "PatientTotal", "PatientOldestDateTP", "AsOf"],
    sql: (p) => `SELECT pl.PatNum, p.LName, p.FName, pl.ProcNum, pc.ProcCode, pc.Descript, pl.ToothNum, pl.Surf,
  ROUND(${PROD}, 2) AS Fee, pl.ProvNum, pr.Abbr AS Provider, pl.DateTP, IFNULL(d.ItemName, '') AS Priority, pl.AptNum,
  IFNULL((SELECT dx.ItemName FROM definition dx WHERE dx.DefNum = pl.Dx AND pl.Dx > 0), '') AS Dx, CURDATE() AS AsOf
${unscheduledFromWhere(p)}
ORDER BY p.LName, p.FName, pl.PatNum, pl.DateTP, pl.ProcNum LIMIT ${cap(p.limit)}`,
    post(rows, p) {
      const totals = new Map();
      const oldest = new Map();
      for (const r of rows) {
        totals.set(r.PatNum, round2((totals.get(r.PatNum) || 0) + Number(r.Fee || 0)));
        const d = dateOnly(r.DateTP);
        if (d && (!oldest.has(r.PatNum) || d < oldest.get(r.PatNum))) oldest.set(r.PatNum, d);
      }
      return rows
        .map((r) => ({ ...r, Fee: Number(r.Fee), DateTP: dateOnly(r.DateTP), AsOf: dateOnly(r.AsOf), PatientTotal: totals.get(r.PatNum), PatientOldestDateTP: oldest.get(r.PatNum) || null }))
        .filter((r) => p.min_total === undefined || r.PatientTotal >= p.min_total);
    },
  },

  // #153 (Treatment Finder "Implants to restore"; Ryan 2026-12-16): implants placed, crown not yet done.
  implants_to_restore: {
    category: "treatment",
    description:
      "Implants placed (completed implant body, body_codes, default D6010 and D6013) between placed_from (default 3 years ago) and placed_to (default 3 months ago, healing time) with no restoration done on the same tooth on or after placement: abutments and single crowns (restoration_codes, default D6056-D6067, D6082-D6088, D6094, D6097, D6194) on that tooth, or any hybrid or overdenture (D6110-D6119) on the patient. One row per implant: PatNum, ToothNum, PlacedDate, RestorationPlanned (1 if a restoration code is treatment-planned on that tooth), PlannedFee. Active patients only.",
    params: {
      placed_from: { type: "date" },
      placed_to: { type: "date" },
      body_codes: { type: "codes", default: ["D6010", "D6013"] },
      restoration_codes: { type: "codes", default: ["D6056", "D6057", "D6058", "D6059", "D6060", "D6061", "D6062", "D6063", "D6064", "D6065", "D6066", "D6067", "D6082", "D6083", "D6084", "D6085", "D6086", "D6087", "D6088", "D6094", "D6097", "D6194"] },
      arch_codes: { type: "codes", default: ["D6110", "D6111", "D6112", "D6113", "D6114", "D6115", "D6116", "D6117", "D6118", "D6119"] },
      patients: { type: "ids" },
      limit: { type: "int", default: 5000 },
    },
    columns: ["PatNum", "LName", "FName", "ProcNum", "ToothNum", "PlacedDate", "RestorationPlanned", "PlannedFee", "AsOf"],
    sql: (p) => `SELECT pl.PatNum, p.LName, p.FName, pl.ProcNum, pl.ToothNum, DATE(pl.ProcDate) AS PlacedDate,
  (SELECT COUNT(*) FROM procedurelog t JOIN procedurecode tc ON tc.CodeNum = t.CodeNum
    WHERE t.PatNum = pl.PatNum AND t.ProcStatus = 1 AND t.ToothNum = pl.ToothNum AND tc.ProcCode IN (${p.restoration_codes})) AS PlannedCount,
  (SELECT IFNULL(SUM(t.ProcFee * (t.UnitQty + t.BaseUnits)), 0) FROM procedurelog t JOIN procedurecode tc ON tc.CodeNum = t.CodeNum
    WHERE t.PatNum = pl.PatNum AND t.ProcStatus = 1 AND t.ToothNum = pl.ToothNum AND tc.ProcCode IN (${p.restoration_codes})) AS PlannedFee,
  CURDATE() AS AsOf
FROM procedurelog pl
JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
JOIN patient p ON p.PatNum = pl.PatNum
WHERE pl.ProcStatus = 2 AND pc.ProcCode IN (${p.body_codes}) AND p.PatStatus = 0
  AND pl.ProcDate >= ${p.placed_from || "DATE_SUB(CURDATE(), INTERVAL 3 YEAR)"} AND pl.ProcDate <= ${p.placed_to || "DATE_SUB(CURDATE(), INTERVAL 3 MONTH)"}${and(p.patients && `pl.PatNum IN (${p.patients})`)}
  AND NOT EXISTS (SELECT 1 FROM procedurelog r JOIN procedurecode rc ON rc.CodeNum = r.CodeNum
    WHERE r.PatNum = pl.PatNum AND r.ProcStatus IN (2, 3, 4) AND r.ProcDate >= pl.ProcDate
      AND ((rc.ProcCode IN (${p.restoration_codes}) AND r.ToothNum = pl.ToothNum) OR rc.ProcCode IN (${p.arch_codes})))
ORDER BY pl.ProcDate, p.LName, p.FName, pl.PatNum LIMIT ${cap(p.limit)}`,
    post: (rows) => rows.map(({ PlannedCount, ...r }) => ({ ...r, PlacedDate: dateOnly(r.PlacedDate), RestorationPlanned: Number(PlannedCount) > 0 ? 1 : 0, PlannedFee: round2(r.PlannedFee), AsOf: dateOnly(r.AsOf) })),
  },

  unscheduled_by_patient: {
    category: "treatment",
    description:
      "Unscheduled treatment, one row per patient (issue #66): how many procedures, their total, the oldest plan date and the codes. Same filters as unscheduled_treatment. Use this for lists; it fits every patient where the per-procedure list would stop at its limit.",
    params: { ...UNSCHEDULED_FILTERS, limit: { type: "int", default: 5000 } },
    columns: ["PatNum", "LName", "FName", "Procedures", "Total", "OldestDateTP", "Codes", "AsOf"],
    sql: (p) => `SELECT pl.PatNum, p.LName, p.FName, COUNT(*) AS Procedures, ROUND(SUM(${PROD}), 2) AS Total, MIN(pl.DateTP) AS OldestDateTP,
  GROUP_CONCAT(DISTINCT pc.ProcCode ORDER BY pc.ProcCode SEPARATOR ',') AS Codes, CURDATE() AS AsOf
${unscheduledFromWhere(p)}
GROUP BY pl.PatNum, p.LName, p.FName${p.min_total !== undefined ? `
HAVING Total >= ${p.min_total}` : ""}
ORDER BY p.LName, p.FName, pl.PatNum LIMIT ${cap(p.limit)}`,
    post: (rows) => rows.map((r) => ({ ...r, Procedures: Number(r.Procedures), Total: round2(r.Total), OldestDateTP: dateOnly(r.OldestDateTP), Codes: r.Codes ? String(r.Codes).split(",") : [], AsOf: dateOnly(r.AsOf) })),
  },

  unscheduled_totals: {
    category: "treatment",
    description: "Unscheduled treatment totals (issue #66): patients, procedures and dollars, never cut off by a row limit. Same filters as unscheduled_treatment.",
    params: { ...UNSCHEDULED_FILTERS },
    columns: ["Patients", "Procedures", "Total", "AsOf"],
    sql: (p) => `SELECT COUNT(*) AS Patients, IFNULL(SUM(x.n), 0) AS Procedures, ROUND(IFNULL(SUM(x.t), 0), 2) AS Total, CURDATE() AS AsOf
FROM (SELECT pl.PatNum, COUNT(*) AS n, SUM(${PROD}) AS t
${unscheduledFromWhere(p)}
GROUP BY pl.PatNum${p.min_total !== undefined ? `
HAVING t >= ${p.min_total}` : ""}) x`,
    post: (rows) => rows.map((r) => ({ Patients: Number(r.Patients), Procedures: Number(r.Procedures), Total: round2(r.Total), AsOf: dateOnly(r.AsOf) })),
  },

  // Issue #77 (Morning huddle). Ryan (2026-12-02): "to schedule" = planned before the patient's
  // last completed visit (so it was presented); "to discuss" = planned at or after it; priority
  // "Declined" counted on its own. Same procedures as unscheduled_treatment (doctor work only).
  plan_status: {
    category: "patients",
    description:
      "For a list of patients (e.g. today's), planned treatment not on a scheduled appointment, split by Status: 'schedule' (planned before the patient's last completed visit, so already presented), 'discuss' (planned at or after it, or never seen since), 'declined' (priority Declined). One row per patient per status: Procedures, Total, Codes, OldestDateTP, LastVisit. Hygiene codes left out unless include_hygiene=true.",
    params: { ...UNSCHEDULED_FILTERS, patients: { type: "ids", required: true } },
    columns: ["PatNum", "Status", "Procedures", "Total", "Codes", "OldestDateTP", "LastVisit"],
    sql: (p) => `SELECT x.PatNum, x.Status, COUNT(*) AS Procedures, ROUND(SUM(x.Fee), 2) AS Total,
  GROUP_CONCAT(DISTINCT x.ProcCode ORDER BY x.ProcCode SEPARATOR ',') AS Codes, MIN(x.DateTP) AS OldestDateTP, MAX(x.LastVisit) AS LastVisit
FROM (SELECT pl.PatNum, pc.ProcCode, pl.DateTP, ${PROD} AS Fee, lv.LastVisit,
    CASE WHEN d.ItemName = 'Declined' THEN 'declined' WHEN lv.LastVisit IS NOT NULL AND pl.DateTP < lv.LastVisit THEN 'schedule' ELSE 'discuss' END AS Status
  ${unscheduledFromWhere(p).replace("LEFT JOIN definition d ON d.DefNum = pl.Priority", `LEFT JOIN definition d ON d.DefNum = pl.Priority
LEFT JOIN (SELECT v.PatNum, MAX(v.ProcDate) AS LastVisit FROM procedurelog v
  WHERE v.ProcStatus = 2 AND v.ProcDate < CURDATE() AND v.PatNum IN (${p.patients}) GROUP BY v.PatNum) lv ON lv.PatNum = pl.PatNum`)}) x
GROUP BY x.PatNum, x.Status
ORDER BY x.PatNum, FIELD(x.Status, 'discuss', 'schedule', 'declined')`,
    post: (rows) =>
      rows.map((r) => ({
        PatNum: Number(r.PatNum),
        Status: r.Status,
        Procedures: Number(r.Procedures || 0),
        Total: round2(Number(r.Total || 0)),
        Codes: String(r.Codes || "").split(",").filter(Boolean),
        OldestDateTP: dateOnly(r.OldestDateTP),
        LastVisit: dateOnly(r.LastVisit),
      })),
  },

  daily_wins: {
    category: "production",
    description:
      "One day's wins, totals only (no names): gross Production completed; NewPatients (first visit that day); treatment Scheduled that day (procedures, hygiene codes left out, on appointments made that day for a later day: ScheduledProcedures, ScheduledAmount); and SameDay treatment (procedures, hygiene codes left out, planned and completed on that same day: SameDayProcedures, SameDayAmount). Production vs goal: use daysheet_goals and production_by_provider.",
    params: { date: { type: "date", required: true }, hygiene_codes: { type: "codes", default: DEFAULT_HYGIENE_CODES } },
    columns: ["Date", "Production", "NewPatients", "ScheduledProcedures", "ScheduledAmount", "SameDayProcedures", "SameDayAmount"],
    sql: (p) => `SELECT ${p.date} AS Date,
  (SELECT ROUND(IFNULL(SUM(${PROD}), 0), 2) FROM procedurelog pl WHERE pl.ProcStatus = 2 AND pl.ProcDate = ${p.date}) AS Production,
  (SELECT COUNT(*) FROM patient p WHERE p.DateFirstVisit = ${p.date} AND p.PatStatus IN (0, 2)) AS NewPatients,
  s.N AS ScheduledProcedures, s.Amt AS ScheduledAmount, sd.N AS SameDayProcedures, sd.Amt AS SameDayAmount
FROM (SELECT COUNT(*) AS N, ROUND(IFNULL(SUM(${PROD}), 0), 2) AS Amt FROM appointment a
    JOIN procedurelog pl ON pl.AptNum = a.AptNum AND pl.ProcStatus IN (1, 2)
    JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
    WHERE a.SecDateTEntry >= ${p.date} AND a.SecDateTEntry < DATE_ADD(${p.date}, INTERVAL 1 DAY)
      AND a.AptDateTime >= DATE_ADD(${p.date}, INTERVAL 1 DAY) AND a.AptStatus IN (1, 2)
      AND pc.ProcCode NOT IN (${p.hygiene_codes})) s,
  (SELECT COUNT(*) AS N, ROUND(IFNULL(SUM(${PROD}), 0), 2) AS Amt FROM procedurelog pl
    JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
    WHERE pl.ProcStatus = 2 AND pl.ProcDate = ${p.date} AND pl.DateTP = ${p.date}
      AND pc.ProcCode NOT IN (${p.hygiene_codes})) sd`,
    post: (rows) =>
      rows.map((r) => ({
        Date: dateOnly(r.Date),
        Production: round2(Number(r.Production || 0)),
        NewPatients: Number(r.NewPatients || 0),
        ScheduledProcedures: Number(r.ScheduledProcedures || 0),
        ScheduledAmount: round2(Number(r.ScheduledAmount || 0)),
        SameDayProcedures: Number(r.SameDayProcedures || 0),
        SameDayAmount: round2(Number(r.SameDayAmount || 0)),
      })),
  },

  finder_patients: {
    category: "patients",
    description:
      "Active patients for the Treatment Finder (issue #51): age today (never the birthdate), primary provider, last completed visit and next scheduled visit. Filters: patients, provider, min_age/max_age, last_visit_after/last_visit_before. No phone, email or address.",
    params: {
      patients: { type: "ids" },
      provider: { type: "id" },
      min_age: { type: "int" },
      max_age: { type: "int" },
      last_visit_after: { type: "date" },
      last_visit_before: { type: "date" },
      limit: { type: "int", default: 2000 },
    },
    // #122: NextVisitBooked, the day the next scheduled visit was made (a call list marks a
    // patient Scheduled by itself when it's on or after the day the list was made).
    columns: ["PatNum", "LName", "FName", "Age", "PriProv", "Provider", "LastVisit", "NextVisit", "NextVisitBooked", "AsOf"],
    sql: (p) => `SELECT p.PatNum, p.LName, p.FName,
  IF(p.Birthdate < '1880-01-01', NULL, TIMESTAMPDIFF(YEAR, p.Birthdate, CURDATE())) AS Age,
  p.PriProv, pr.Abbr AS Provider,
  (SELECT DATE(MAX(a.AptDateTime)) FROM appointment a WHERE a.PatNum = p.PatNum AND a.AptStatus = 2) AS LastVisit,
  (SELECT DATE(MIN(a.AptDateTime)) FROM appointment a WHERE a.PatNum = p.PatNum AND a.AptStatus = 1 AND a.AptDateTime >= CURDATE()) AS NextVisit,
  (SELECT DATE(a.SecDateTEntry) FROM appointment a WHERE a.PatNum = p.PatNum AND a.AptStatus = 1 AND a.AptDateTime >= CURDATE() ORDER BY a.AptDateTime, a.AptNum LIMIT 1) AS NextVisitBooked,
  CURDATE() AS AsOf
FROM patient p
LEFT JOIN provider pr ON pr.ProvNum = p.PriProv
WHERE p.PatStatus = 0${and(p.patients && `p.PatNum IN (${p.patients})`)}${and(p.provider && `p.PriProv = ${p.provider}`)}
HAVING 1 = 1${and(p.min_age !== undefined && `Age >= ${p.min_age}`)}${and(p.max_age !== undefined && `Age <= ${p.max_age}`)}${and(p.last_visit_after && `LastVisit >= ${p.last_visit_after}`)}${and(p.last_visit_before && `LastVisit < ${p.last_visit_before}`)}
ORDER BY p.LName, p.FName, p.PatNum LIMIT ${cap(p.limit)}`,
    post: (rows) =>
      rows.map((r) => ({ ...r, Age: r.Age === null || r.Age === undefined ? null : Number(r.Age), PriProv: Number(r.PriProv), LastVisit: dateOnly(r.LastVisit), NextVisit: dateOnly(r.NextVisit), NextVisitBooked: dateOnly(r.NextVisitBooked), AsOf: dateOnly(r.AsOf) })),
  },

  // #130 (Practice Numbers): the doctor's exams on hygiene visits, for the hygiene department's
  // share of production counted the industry way. Office totals per provider; no patient details.
  hygiene_exams: {
    category: "production",
    description:
      "Completed exams (exam_codes, default D0120, D0140, D0145, D0150, D0160, D0170, D0180) charted to a provider who is not a hygienist, on the same patient and day as a completed hygiene procedure (hygiene_procs, default cleanings, scaling, perio maintenance and debridement: D1110, D1120, D4341, D4342, D4346, D4355, D4910). Per provider (and per Month with by=month): ExamCount and ExamFees (fee x units, as production_by_provider). Totals only.",
    params: {
      from: { type: "date", required: true },
      to: { type: "date", required: true },
      by: { type: enumType("total", "month"), default: "total" },
      exam_codes: { type: "codes", default: ["D0120", "D0140", "D0145", "D0150", "D0160", "D0170", "D0180"] },
      hygiene_procs: { type: "codes", default: ["D1110", "D1120", "D4341", "D4342", "D4346", "D4355", "D4910"] },
    },
    columns: ["ProvNum", "ExamCount", "ExamFees"],
    columnsFor: (p) => (p.by === "month" ? ["Month", "ProvNum", "ExamCount", "ExamFees"] : null),
    sql: (p) => {
      const m = p.by === "month";
      return `SELECT ${m ? "DATE_FORMAT(e.ProcDate, '%Y-%m') AS Month, " : ""}e.ProvNum, COUNT(*) AS ExamCount, ROUND(SUM(e.ProcFee * (e.UnitQty + e.BaseUnits)), 2) AS ExamFees
FROM procedurelog e
JOIN procedurecode ec ON ec.CodeNum = e.CodeNum
JOIN provider pv ON pv.ProvNum = e.ProvNum AND pv.IsSecondary = 0
WHERE e.ProcStatus = 2 AND e.ProcDate BETWEEN ${p.from} AND ${p.to} AND ec.ProcCode IN (${p.exam_codes})
  AND EXISTS (SELECT 1 FROM procedurelog h JOIN procedurecode hc ON hc.CodeNum = h.CodeNum
    WHERE h.PatNum = e.PatNum AND h.ProcDate = e.ProcDate AND h.ProcStatus = 2 AND hc.ProcCode IN (${p.hygiene_procs}))
GROUP BY ${m ? "DATE_FORMAT(e.ProcDate, '%Y-%m'), " : ""}e.ProvNum
ORDER BY ${m ? "Month, " : ""}e.ProvNum`;
    },
    post: (rows, p) =>
      rows.map((r) => ({ ...(p && p.by === "month" ? { Month: String(r.Month) } : {}), ProvNum: Number(r.ProvNum), ExamCount: Number(r.ExamCount), ExamFees: round2(Number(r.ExamFees || 0)) })),
  },

  // #122: "back on hygiene" call list.
  hygiene_lapsed: {
    category: "patients",
    description:
      "Active patients who were steady with hygiene and are now off the schedule: at least min_visits completed cleanings (codes, default D1110, D1120, D4346, D4910) on different days in the 'years' before the cutoff (today minus lapsed_months), the last one before that cutoff, and no scheduled appointment from today on. One row per patient: HygieneVisits (in that window), LastHygiene.",
    params: {
      min_visits: { type: "int", default: 3 },
      years: { type: "int", default: 3 },
      lapsed_months: { type: "int", default: 9 },
      codes: { type: "codes", default: REAPPOINT_CODE_LIST },
      limit: { type: "int", default: 5000 },
    },
    columns: ["PatNum", "LName", "FName", "HygieneVisits", "LastHygiene", "AsOf"],
    sql: (p) => {
      const n = Math.min(Math.max(Number(p.min_visits) || 3, 1), 50);
      const y = Math.min(Math.max(Number(p.years) || 3, 1), 10);
      const l = Math.min(Math.max(Number(p.lapsed_months) || 9, 1), 60);
      const cutoff = `DATE_SUB(CURDATE(), INTERVAL ${l} MONTH)`;
      return `SELECT p.PatNum, p.LName, p.FName, h.Visits AS HygieneVisits, h.LastHyg AS LastHygiene, CURDATE() AS AsOf
FROM (SELECT pl.PatNum, COUNT(DISTINCT CASE WHEN pl.ProcDate >= DATE_SUB(${cutoff}, INTERVAL ${y} YEAR) THEN pl.ProcDate END) AS Visits, MAX(pl.ProcDate) AS LastHyg
  FROM procedurelog pl JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
  WHERE pl.ProcStatus = 2 AND pc.ProcCode IN (${p.codes})
  GROUP BY pl.PatNum
  HAVING LastHyg < ${cutoff} AND Visits >= ${n}) h
JOIN patient p ON p.PatNum = h.PatNum AND p.PatStatus = 0
WHERE NOT EXISTS (SELECT 1 FROM appointment a WHERE a.PatNum = p.PatNum AND a.AptStatus = 1 AND a.AptDateTime >= CURDATE())
ORDER BY p.LName, p.FName, p.PatNum LIMIT ${cap(p.limit)}`;
    },
    post: (rows) => rows.map((r) => ({ ...r, PatNum: Number(r.PatNum), HygieneVisits: Number(r.HygieneVisits), LastHygiene: dateOnly(r.LastHygiene), AsOf: dateOnly(r.AsOf) })),
  },

  // #122: a call list's results ("$ of planned treatment now booked").
  booked_by_patient: {
    category: "treatment",
    description:
      "For a list of patients: planned procedures on a scheduled appointment from today on, one row per patient who has any: Procedures, Total (same fee math as unscheduled_by_patient; hygiene codes left out unless include_hygiene=true).",
    params: {
      patients: { type: "ids", required: true },
      hygiene_codes: { type: "codes", default: DEFAULT_HYGIENE_CODES },
      include_hygiene: { type: enumType("true", "false"), default: "false" },
    },
    columns: ["PatNum", "Procedures", "Total", "AsOf"],
    sql: (p) => `SELECT pl.PatNum, COUNT(*) AS Procedures, ROUND(SUM(${PROD}), 2) AS Total, CURDATE() AS AsOf
FROM procedurelog pl
JOIN patient p ON p.PatNum = pl.PatNum AND p.PatStatus = 0
JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
JOIN appointment a ON a.AptNum = pl.AptNum AND pl.AptNum > 0 AND a.AptStatus = 1 AND a.AptDateTime >= CURDATE()
WHERE pl.ProcStatus = 1 AND pl.PatNum IN (${p.patients})${and(p.include_hygiene !== "true" && `pc.ProcCode NOT IN (${p.hygiene_codes})`)}
GROUP BY pl.PatNum
ORDER BY pl.PatNum`,
    post: (rows) => rows.map((r) => ({ PatNum: Number(r.PatNum), Procedures: Number(r.Procedures), Total: round2(r.Total), AsOf: dateOnly(r.AsOf) })),
  },

  no_future_appointment: {
    category: "patients",
    description:
      "Active patients with no scheduled appointment from today on, with their last completed visit and planned treatment total (hygiene codes left out of the total). Patients never seen are left out unless include_never_seen=true.",
    params: {
      hygiene_codes: { type: "codes", default: DEFAULT_HYGIENE_CODES },
      last_visit_after: { type: "date" },
      last_visit_before: { type: "date" },
      provider: { type: "id" },
      include_never_seen: { type: enumType("true", "false"), default: "false" },
      limit: { type: "int", default: 2000 },
    },
    columns: ["PatNum", "LName", "FName", "LastVisit", "PlannedTotal", "AsOf"],
    sql: (p) => `SELECT p.PatNum, p.LName, p.FName, p.PriProv, pr.Abbr AS Provider,
  (SELECT DATE(MAX(a.AptDateTime)) FROM appointment a WHERE a.PatNum = p.PatNum AND a.AptStatus = 2) AS LastVisit,
  (SELECT ROUND(IFNULL(SUM(${PROD}), 0), 2) FROM procedurelog pl JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
    WHERE pl.PatNum = p.PatNum AND pl.ProcStatus = 1 AND pc.ProcCode NOT IN (${p.hygiene_codes})) AS PlannedTotal,
  CURDATE() AS AsOf
FROM patient p
LEFT JOIN provider pr ON pr.ProvNum = p.PriProv
WHERE p.PatStatus = 0
  AND NOT EXISTS (SELECT 1 FROM appointment a WHERE a.PatNum = p.PatNum AND a.AptStatus = 1 AND a.AptDateTime >= CURDATE())${and(p.provider && `p.PriProv = ${p.provider}`)}
HAVING ${p.include_never_seen === "true" ? "1 = 1" : "LastVisit IS NOT NULL"}${and(p.last_visit_after && `LastVisit >= ${p.last_visit_after}`)}${and(p.last_visit_before && `LastVisit < ${p.last_visit_before}`)}
ORDER BY LastVisit DESC, p.PatNum LIMIT ${cap(p.limit)}`,
    post: (rows) => rows.map((r) => ({ ...r, LastVisit: dateOnly(r.LastVisit), PlannedTotal: Number(r.PlannedTotal || 0), AsOf: dateOnly(r.AsOf) })),
  },

  frequency_history: {
    category: "patients",
    description:
      "Like xray_history for the usual frequency-limited procedures (#157, Insurance \"Eligible now?\"): per patient and category, the dates done (newest first, 10 years), the last date, and the primary plan's frequency limit, the date it's next covered and whether it's covered now. Categories: BWX, FMX, PANO, PROPHY (D1110, D1120, D4910), EXAM (D0120, D0150, D0180, D0140), FLUORIDE (D1206, D1208), SRP (D4341, D4342; also ByQuadrant: the last date per quadrant), CBCT (D0367). Give patients (PatNums) or date (everyone on that day's schedule). From the plan's benefit table; not a live eligibility check.",
    params: { patients: { type: "ids" }, date: { type: "date" }, categories: { type: categoriesType, default: Object.keys(FREQ_CATEGORIES) }, limit: { type: "int", default: 4000 } },
    columns: ["PatNum", "LName", "FName", "Category", "LastDate", "Dates", "ByQuadrant", "CountLast12Months", "Carrier", "Limit", "NextCovered", "CoveredNow", "AsOf"],
    check(p) {
      if (!p.patients && !p.date) throw new Error('needs "patients" or "date"');
    },
    sql: (p) => historySql(p, Object.fromEntries((p.categories || Object.keys(FREQ_CATEGORIES)).map((c) => [c, FREQ_CATEGORIES[c]]))),
    post: (rows) => rows.map(xrayRow),
  },

  xray_history: {
    category: "patients",
    description:
      "Last bitewing (BWX), full-mouth (FMX), and panoramic (PANO) x-ray dates per patient (what the Daysheet shows), with the primary plan's frequency limit and the date it's next covered. Give patients (PatNums) or date (everyone on that day's schedule). Insurance limits come from the plan's benefit table; it is not a live eligibility check.",
    params: { patients: { type: "ids" }, date: { type: "date" }, limit: { type: "int", default: 2000 } },
    columns: ["PatNum", "LName", "FName", "Category", "LastDate", "Limit", "NextCovered", "CoveredNow", "AsOf"],
    check(p) {
      if (!p.patients && !p.date) throw new Error('needs "patients" or "date"');
    },
    sql: (p) => historySql(p, XRAY_CATEGORIES),
    post: (rows) => rows.map(xrayRow),
  },

  insurance_coverage: {
    category: "insurance",
    description:
      "Every insurance plan one patient has (all ordinals), as recorded in Open Dental: subscriber, plan, carrier and payer ID, how many patients share the plan, this benefit year's annual maximum and use, and the individual deductible and how much of it is met. Not a live check with the insurer (issue #55).",
    params: { patient: { type: "id", required: true } },
    columns: ["PatPlanNum", "Ordinal", "Relationship", "PatID", "InsSubNum", "Subscriber", "SubscriberName", "SubscriberID", "DateEffective", "DateTerm", "PlanNum", "GroupName", "GroupNum", "MonthRenew", "PlanType", "PlanNote", "CarrierNum", "CarrierName", "ElectID", "Phone", "Address", "City", "State", "Zip", "PatientsOnPlan", "BenefitYearStart", "AnnualMax", "Used", "Remaining", "DeductibleInd", "DeductibleMet", "IsEstimate", "AsOf"],
    sql: (p) => `SELECT t.*,
  (SELECT ROUND(IFNULL(SUM(CASE WHEN cp.Status = 0 THEN cp.InsPayEst ELSE cp.InsPayAmt END), 0), 2) FROM claimproc cp
    WHERE cp.PatNum = t.PatNum AND cp.InsSubNum = t.InsSubNum AND cp.Status IN (0, 1, 3, 4, 9)
      AND cp.ProcDate >= t.BenefitYearStart AND cp.ProcDate < DATE_ADD(t.BenefitYearStart, INTERVAL 1 YEAR)) AS Used,
  (SELECT ROUND(IFNULL(SUM(cp.DedApplied), 0), 2) FROM claimproc cp
    WHERE cp.PatNum = t.PatNum AND cp.InsSubNum = t.InsSubNum AND cp.Status IN (0, 1, 3, 4, 9)
      AND cp.ProcDate >= t.BenefitYearStart AND cp.ProcDate < DATE_ADD(t.BenefitYearStart, INTERVAL 1 YEAR)) AS DeductibleMet
FROM (SELECT pp.PatNum, pp.PatPlanNum, pp.Ordinal, pp.Relationship, pp.PatID,
    isub.InsSubNum, isub.Subscriber, CONCAT(sp.LName, ', ', sp.FName) AS SubscriberName, isub.SubscriberID, isub.DateEffective, isub.DateTerm,
    ip.PlanNum, ip.GroupName, ip.GroupNum, ip.MonthRenew, ip.PlanType, LEFT(ip.PlanNote, 500) AS PlanNote,
    ca.CarrierNum, ca.CarrierName, ca.ElectID, ca.Phone, ca.Address, ca.City, ca.State, ca.Zip,
    (SELECT COUNT(DISTINCT pp2.PatNum) FROM patplan pp2 JOIN inssub s2 ON s2.InsSubNum = pp2.InsSubNum WHERE s2.PlanNum = ip.PlanNum) AS PatientsOnPlan,
    CASE WHEN ip.MonthRenew IN (0, 1) THEN MAKEDATE(YEAR(CURDATE()), 1)
         WHEN ip.MonthRenew <= MONTH(CURDATE()) THEN STR_TO_DATE(CONCAT(YEAR(CURDATE()), '-', ip.MonthRenew, '-01'), '%Y-%m-%d')
         ELSE STR_TO_DATE(CONCAT(YEAR(CURDATE()) - 1, '-', ip.MonthRenew, '-01'), '%Y-%m-%d') END AS BenefitYearStart,
    (SELECT b.MonetaryAmt FROM benefit b
      WHERE b.BenefitType = 5 AND b.CovCatNum = 0 AND b.CodeNum = 0 AND b.MonetaryAmt > 0 AND b.QuantityQualifier = 0
        AND b.TimePeriod IN (1, 2) AND b.CoverageLevel <> 2 AND (b.PlanNum = ip.PlanNum OR b.PatPlanNum = pp.PatPlanNum)
      ORDER BY b.PatPlanNum DESC, b.BenefitNum LIMIT 1) AS AnnualMax,
    (SELECT b.MonetaryAmt FROM benefit b
      WHERE b.BenefitType = 2 AND b.CovCatNum = 0 AND b.CodeNum = 0 AND b.MonetaryAmt >= 0 AND b.CoverageLevel = 1
        AND b.TimePeriod IN (1, 2) AND (b.PlanNum = ip.PlanNum OR b.PatPlanNum = pp.PatPlanNum)
      ORDER BY b.PatPlanNum DESC, b.BenefitNum LIMIT 1) AS DeductibleInd,
    CURDATE() AS AsOf
  FROM patplan pp
  JOIN inssub isub ON isub.InsSubNum = pp.InsSubNum
  JOIN insplan ip ON ip.PlanNum = isub.PlanNum
  JOIN carrier ca ON ca.CarrierNum = ip.CarrierNum
  LEFT JOIN patient sp ON sp.PatNum = isub.Subscriber
  WHERE pp.PatNum = ${p.patient}) t
ORDER BY t.Ordinal, t.PatPlanNum`,
    post: (rows) =>
      rows.map((r) => {
        const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
        const max = num(r.AnnualMax);
        const used = round2(Number(r.Used || 0));
        const { PatNum, ...rest } = r;
        return {
          ...rest,
          Ordinal: Number(r.Ordinal),
          Relationship: Number(r.Relationship),
          MonthRenew: Number(r.MonthRenew),
          PatientsOnPlan: Number(r.PatientsOnPlan),
          DateEffective: dateOnly(r.DateEffective),
          DateTerm: dateOnly(r.DateTerm),
          BenefitYearStart: dateOnly(r.BenefitYearStart),
          AnnualMax: max,
          Used: used,
          Remaining: max === null ? null : Math.max(0, round2(max - used)),
          DeductibleInd: num(r.DeductibleInd),
          DeductibleMet: round2(Number(r.DeductibleMet || 0)),
          IsEstimate: true,
          AsOf: dateOnly(r.AsOf),
        };
      }),
  },

  insurance_benefits: {
    category: "insurance",
    description:
      "The benefit rows of some insurance plans (plans) and patient-level overrides (patplans), as recorded in Open Dental, with coverage category, procedure code and code group names. Raw rows; the Insurance module puts them into words (issue #55).",
    params: { plans: { type: "ids" }, patplans: { type: "ids" }, limit: { type: "int", default: 2000 } },
    check: (p) => {
      if (!p.plans && !p.patplans) throw new Error("give plans and/or patplans");
    },
    columns: ["BenefitNum", "PlanNum", "PatPlanNum", "CovCatNum", "CovCatName", "EbenefitCat", "BenefitType", "Percent", "MonetaryAmt", "TimePeriod", "QuantityQualifier", "Quantity", "CodeNum", "ProcCode", "CodeGroupNum", "CodeGroupName", "CoverageLevel"],
    sql: (p) => `SELECT b.BenefitNum, b.PlanNum, b.PatPlanNum, b.CovCatNum, cc.Description AS CovCatName, cc.EbenefitCat,
  b.BenefitType, b.Percent, b.MonetaryAmt, b.TimePeriod, b.QuantityQualifier, b.Quantity, b.CodeNum, pc.ProcCode,
  b.CodeGroupNum, cg.GroupName AS CodeGroupName, b.CoverageLevel
FROM benefit b
LEFT JOIN covcat cc ON cc.CovCatNum = b.CovCatNum
LEFT JOIN procedurecode pc ON pc.CodeNum = b.CodeNum
LEFT JOIN codegroup cg ON cg.CodeGroupNum = b.CodeGroupNum
WHERE ${[p.plans && `b.PlanNum IN (${p.plans})`, p.patplans && `b.PatPlanNum IN (${p.patplans})`].filter(Boolean).join(" OR ")}
ORDER BY b.PlanNum, b.PatPlanNum, b.BenefitNum LIMIT ${cap(p.limit)}`,
    post: (rows) =>
      rows.map((r) => {
        const out = { ...r };
        for (const k of ["BenefitNum", "PlanNum", "PatPlanNum", "CovCatNum", "EbenefitCat", "BenefitType", "Percent", "MonetaryAmt", "TimePeriod", "QuantityQualifier", "Quantity", "CodeNum", "CodeGroupNum", "CoverageLevel"]) {
          out[k] = r[k] === null || r[k] === undefined || r[k] === "" ? null : Number(r[k]);
        }
        return out;
      }),
  },

  insurance_verified: {
    category: "insurance",
    description:
      "When each patient's insurance was last verified: the newer of (a) their newest commlog whose note starts with \"Benefits verified\" (what the Insurance module writes) and (b) Open Dental's own Insurance Verification date on any of their plans (enrollment on the patplan, or benefits on the plan). For some patients, or everyone on one day's schedule (issues #55, #56).",
    params: { patients: { type: "ids" }, date: { type: "date" } },
    check: (p) => {
      if (!p.patients && !p.date) throw new Error("give patients or date");
    },
    columns: ["PatNum", "LastVerified"],
    sql: (p) => `SELECT p.PatNum, NULLIF(GREATEST(
    IFNULL((SELECT DATE(MAX(c.CommDateTime)) FROM commlog c WHERE c.PatNum = p.PatNum AND c.Note LIKE 'Benefits verified%'), '0001-01-01'),
    IFNULL((SELECT DATE(MAX(iv.DateLastVerified)) FROM patplan pp JOIN insverify iv ON iv.FKey = pp.PatPlanNum AND iv.VerifyType = 2 WHERE pp.PatNum = p.PatNum), '0001-01-01'),
    IFNULL((SELECT DATE(MAX(iv.DateLastVerified)) FROM patplan pp JOIN inssub s ON s.InsSubNum = pp.InsSubNum JOIN insverify iv ON iv.FKey = s.PlanNum AND iv.VerifyType = 1 WHERE pp.PatNum = p.PatNum), '0001-01-01')
  ), '0001-01-01') AS LastVerified
FROM patient p
WHERE ${[
      p.patients && `p.PatNum IN (${p.patients})`,
      p.date && `p.PatNum IN (SELECT a.PatNum FROM appointment a WHERE a.AptDateTime >= ${p.date} AND a.AptDateTime < DATE_ADD(${p.date}, INTERVAL 1 DAY) AND a.AptStatus IN (1, 2))`,
    ]
      .filter(Boolean)
      .join(" AND ")}
ORDER BY p.PatNum LIMIT 5000`,
    post: (rows) => rows.map((r) => ({ PatNum: Number(r.PatNum), LastVerified: dateOnly(r.LastVerified) })),
  },

  insurance_verify_dates: {
    category: "insurance",
    description: "Open Dental's own Insurance Verification dates for some patplans: the patient's enrollment (on the patplan) and the plan's benefits (on its plan). Null when never verified. For the Insurance tools' read-back (issue #56).",
    params: { patplans: { type: "ids", required: true } },
    columns: ["PatPlanNum", "PatNum", "PlanNum", "EnrollmentVerified", "BenefitsVerified"],
    sql: (p) => `SELECT pp.PatPlanNum, pp.PatNum, s.PlanNum,
  (SELECT DATE(MAX(iv.DateLastVerified)) FROM insverify iv WHERE iv.FKey = pp.PatPlanNum AND iv.VerifyType = 2) AS EnrollmentVerified,
  (SELECT DATE(MAX(iv.DateLastVerified)) FROM insverify iv WHERE iv.FKey = s.PlanNum AND iv.VerifyType = 1) AS BenefitsVerified
FROM patplan pp JOIN inssub s ON s.InsSubNum = pp.InsSubNum
WHERE pp.PatPlanNum IN (${p.patplans})
ORDER BY pp.PatPlanNum`,
    post: (rows) =>
      rows.map((r) => ({ PatPlanNum: Number(r.PatPlanNum), PatNum: Number(r.PatNum), PlanNum: Number(r.PlanNum), EnrollmentVerified: dateOnly(r.EnrollmentVerified) || null, BenefitsVerified: dateOnly(r.BenefitsVerified) || null })),
  },

  insurance_plan_usage: {
    category: "insurance",
    description: "How many subscribers and patients use each of some insurance plans, so a change to a shared plan can say who else it affects (issue #56).",
    params: { plans: { type: "ids", required: true } },
    columns: ["PlanNum", "Subscribers", "PatientsOnPlan"],
    sql: (p) => `SELECT ip.PlanNum,
  (SELECT COUNT(*) FROM inssub s WHERE s.PlanNum = ip.PlanNum) AS Subscribers,
  (SELECT COUNT(DISTINCT pp.PatNum) FROM patplan pp JOIN inssub s ON s.InsSubNum = pp.InsSubNum WHERE s.PlanNum = ip.PlanNum) AS PatientsOnPlan
FROM insplan ip WHERE ip.PlanNum IN (${p.plans}) ORDER BY ip.PlanNum`,
    post: (rows) => rows.map((r) => ({ PlanNum: Number(r.PlanNum), Subscribers: Number(r.Subscribers), PatientsOnPlan: Number(r.PatientsOnPlan) })),
  },

  insurance_remaining: {
    category: "patients",
    description:
      "ESTIMATE of each patient's primary dental plan for the current benefit year: annual maximum, insurance used so far (paid plus pending estimates) and remaining. Based on what's recorded in Open Dental, not a live check with the insurer. CoverageChanged: when the primary coverage was last added or changed (plan link, subscriber coverage or plan); newer than LastVerified = changed since verified.",
    params: { patients: { type: "ids" }, carrier: { type: "id" }, min_remaining: { type: "money" }, limit: { type: "int", default: 2000 } },
    columns: ["PatNum", "LName", "FName", "Carrier", "BenefitYearStart", "AnnualMax", "Used", "Remaining", "IsEstimate", "LastVerified", "CoverageChanged", "AsOf"],
    sql: (p) => `${insuranceRemainingBase(p)}
ORDER BY t.LName, t.FName, t.PatNum LIMIT ${cap(p.limit)}`,
    post(rows, p) {
      return rows
        .map((r) => {
          const max = r.AnnualMax === null || r.AnnualMax === undefined || r.AnnualMax === "" ? null : Number(r.AnnualMax);
          const used = round2(Number(r.Used || 0));
          return {
            ...r,
            BenefitYearStart: dateOnly(r.BenefitYearStart),
            AnnualMax: max,
            Used: used,
            Remaining: max === null ? null : Math.max(0, round2(max - used)),
            IsEstimate: true,
            LastVerified: dateOnly(r.LastVerified),
            // Date and time; newer than LastVerified means "plan changed since it was verified".
            CoverageChanged: r.CoverageChanged ? String(r.CoverageChanged).replace("T", " ").slice(0, 19) : null,
            AsOf: dateOnly(r.AsOf),
          };
        })
        .filter((r) => p.min_remaining === undefined || (r.Remaining !== null && r.Remaining >= p.min_remaining));
    },
  },

  // #102: the Daysheet's "leaving without the next visit booked". One row per patient asked for.
  recall_for_patients: {
    category: "schedule",
    description:
      "For a list of patients (up to 500, e.g. one day's): the hygiene recall due soonest (Prophy, Child Prophy or Perio) and the first scheduled appointment after date. RecallDue set and NextVisit empty = leaving without the next visit booked.",
    params: { patients: { type: "ids", required: true }, date: { type: "date", required: true } },
    columns: ["PatNum", "RecallType", "RecallDue", "NextVisit"],
    sql: (p) => {
      const hyg = `FROM recall r JOIN recalltype rt ON rt.RecallTypeNum = r.RecallTypeNum
    WHERE r.PatNum = p.PatNum AND rt.Description IN (${HYGIENE_RECALL_TYPES}) AND r.IsDisabled = 0 AND r.DateDue > '0001-01-01'`;
      return `SELECT p.PatNum,
  (SELECT rt.Description ${hyg} ORDER BY r.DateDue, r.RecallNum LIMIT 1) AS RecallType,
  (SELECT MIN(r.DateDue) ${hyg}) AS RecallDue,
  (SELECT MIN(a.AptDateTime) FROM appointment a WHERE a.PatNum = p.PatNum AND a.AptStatus = 1 AND a.AptDateTime >= DATE_ADD(${p.date}, INTERVAL 1 DAY)) AS NextVisit
FROM patient p WHERE p.PatNum IN (${p.patients}) ORDER BY p.PatNum`;
    },
    post: (rows) => rows.map((r) => ({ PatNum: Number(r.PatNum), RecallType: r.RecallType || null, RecallDue: dateOnly(r.RecallDue), NextVisit: dateOnly(r.NextVisit) ? String(r.NextVisit).replace("T", " ").slice(0, 19) : null })),
  },

  daysheet: {
    category: "schedule",
    description:
      "One day's appointments (scheduled and complete; broken too with include_broken=true) with patient, provider, hygienist, operatory, confirmation, length and procedures.",
    params: { date: { type: "date", required: true }, provider: { type: "id" }, op: { type: "id" }, include_broken: { type: enumType("true", "false"), default: "false" } },
    columns: ["AptNum", "AptDateTime", "Time", "Minutes", "Status", "PatNum", "LName", "FName", "Preferred", "Age", "ProvNum", "Provider", "ProvHyg", "Hygienist", "OpNum", "OpName", "OpOrder", "IsHygiene", "IsNewPatient", "Confirmed", "Procedures", "ProcDescript", "ScheduledFee"],
    sql: (p) => `SELECT a.AptNum, a.AptDateTime, LENGTH(a.Pattern) * 5 AS Minutes, a.AptStatus, a.PatNum, p.LName, p.FName, p.Preferred,
  IF(p.Birthdate < '1880-01-01', NULL, TIMESTAMPDIFF(YEAR, p.Birthdate, DATE(a.AptDateTime))) AS Age,
  a.ProvNum, pr.Abbr AS Provider, a.ProvHyg, ph.Abbr AS Hygienist, a.Op AS OpNum, o.OpName, o.ItemOrder AS OpOrder, a.ProcDescript, a.IsHygiene, a.IsNewPatient,
  IFNULL(dc.ItemName, '') AS Confirmed,
  (SELECT GROUP_CONCAT(CONCAT(pc.ProcCode, IF(pl.ToothNum <> '', CONCAT(' #', pl.ToothNum), ''), IF(pl.Surf <> '', CONCAT(' ', pl.Surf), '')) ORDER BY pl.ProcNum SEPARATOR ', ')
    FROM procedurelog pl JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum WHERE pl.AptNum = a.AptNum AND pl.ProcStatus IN (1, 2)) AS Procedures,
  (SELECT ROUND(IFNULL(SUM(${PROD}), 0), 2) FROM procedurelog pl WHERE pl.AptNum = a.AptNum AND pl.ProcStatus IN (1, 2)) AS ScheduledFee
FROM appointment a
JOIN patient p ON p.PatNum = a.PatNum
LEFT JOIN provider pr ON pr.ProvNum = a.ProvNum
LEFT JOIN provider ph ON ph.ProvNum = a.ProvHyg
LEFT JOIN operatory o ON o.OperatoryNum = a.Op
LEFT JOIN definition dc ON dc.DefNum = a.Confirmed
WHERE a.AptDateTime >= ${p.date} AND a.AptDateTime < DATE_ADD(${p.date}, INTERVAL 1 DAY)
  AND a.AptStatus IN (${p.include_broken === "true" ? "1, 2, 5" : "1, 2"})${and(p.provider && `(a.ProvNum = ${p.provider} OR a.ProvHyg = ${p.provider})`)}${and(p.op && `a.Op = ${p.op}`)}
ORDER BY a.AptDateTime, o.ItemOrder, a.AptNum`,
    post: (rows) =>
      rows.map(({ AptStatus, ...r }) => ({
        ...r,
        AptDateTime: String(r.AptDateTime).replace("T", " ").slice(0, 19),
        Time: String(r.AptDateTime).replace("T", " ").slice(11, 16),
        Minutes: Number(r.Minutes || 0),
        Status: APT_STATUS[Number(AptStatus)] || String(AptStatus),
        IsHygiene: truthy(r.IsHygiene),
        IsNewPatient: truthy(r.IsNewPatient),
        Procedures: r.Procedures || "",
        ProcDescript: r.ProcDescript || "",
        Age: r.Age === null || r.Age === undefined || r.Age === "" ? null : Number(r.Age),
        OpOrder: r.OpOrder === null || r.OpOrder === undefined ? null : Number(r.OpOrder),
        ScheduledFee: Number(r.ScheduledFee || 0),
        ProvNum: Number(r.ProvNum || 0),
        ProvHyg: Number(r.ProvHyg || 0),
      })),
  },

  daysheet_goals: {
    category: "schedule",
    description:
      "One day's production goal per provider who is scheduled or has scheduled work that day: hourly goal (Open Dental's provider setting) x scheduled hours (provider schedule), and the production already on that day's scheduled and complete appointments.",
    params: { date: { type: "date", required: true } },
    columns: ["ProvNum", "Provider", "IsHygienist", "HourlyGoal", "Hours", "Goal", "ScheduledProduction"],
    sql: (p) => `SELECT pv.ProvNum, pv.Abbr AS Provider, pv.IsSecondary AS IsHygienist, pv.HourlyProdGoalAmt AS HourlyGoal,
  IFNULL(s.Secs, 0) AS Secs, IFNULL(w.Prod, 0) AS ScheduledProduction
FROM provider pv
LEFT JOIN (SELECT sc.ProvNum, SUM(TIME_TO_SEC(TIMEDIFF(sc.StopTime, sc.StartTime))) AS Secs FROM schedule sc
  WHERE sc.SchedDate = ${p.date} AND sc.SchedType = 1 AND sc.ProvNum > 0 AND sc.StopTime > sc.StartTime GROUP BY sc.ProvNum) s ON s.ProvNum = pv.ProvNum
LEFT JOIN (SELECT pl.ProvNum, ROUND(SUM(${PROD}), 2) AS Prod FROM appointment a
  JOIN procedurelog pl ON pl.AptNum = a.AptNum AND pl.ProcStatus IN (1, 2)
  WHERE a.AptDateTime >= ${p.date} AND a.AptDateTime < DATE_ADD(${p.date}, INTERVAL 1 DAY) AND a.AptStatus IN (1, 2) GROUP BY pl.ProvNum) w ON w.ProvNum = pv.ProvNum
WHERE s.ProvNum IS NOT NULL OR w.ProvNum IS NOT NULL
ORDER BY pv.IsSecondary, pv.ItemOrder, pv.ProvNum`,
    post: (rows) => rows.map(goalRow),
  },

  // Issue #76: the month's goal = the daily provider goals added up (Daysheet, Practice Numbers).
  goals_by_day: {
    category: "schedule",
    description:
      "daysheet_goals for every day from 'from' to 'to' (at most 93 days): one row per day per provider who is scheduled or has scheduled work that day, with Goal (hourly goal x scheduled hours) and ScheduledProduction (scheduled and complete appointments). Add these up for a monthly goal; with production_by_day: produced so far + scheduled for the rest = projected.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    check: (p) => {
      if ((Date.parse(p.to) - Date.parse(p.from)) / 86400000 > 92) throw new Error("covers at most 93 days");
    },
    columns: ["Date", "ProvNum", "Provider", "IsHygienist", "HourlyGoal", "Hours", "Goal", "ScheduledProduction"],
    sql: (p) => `SELECT k.D AS Date, pv.ProvNum, pv.Abbr AS Provider, pv.IsSecondary AS IsHygienist, pv.HourlyProdGoalAmt AS HourlyGoal,
  IFNULL(s.Secs, 0) AS Secs, IFNULL(w.Prod, 0) AS ScheduledProduction
FROM (SELECT sc.SchedDate AS D, sc.ProvNum FROM schedule sc
    WHERE sc.SchedDate BETWEEN ${p.from} AND ${p.to} AND sc.SchedType = 1 AND sc.ProvNum > 0 AND sc.StopTime > sc.StartTime
  UNION
  SELECT DATE(a.AptDateTime) AS D, pl.ProvNum FROM appointment a
    JOIN procedurelog pl ON pl.AptNum = a.AptNum AND pl.ProcStatus IN (1, 2)
    WHERE a.AptDateTime >= ${p.from} AND a.AptDateTime < DATE_ADD(${p.to}, INTERVAL 1 DAY) AND a.AptStatus IN (1, 2)) k
JOIN provider pv ON pv.ProvNum = k.ProvNum
LEFT JOIN (SELECT sc.SchedDate AS D, sc.ProvNum, SUM(TIME_TO_SEC(TIMEDIFF(sc.StopTime, sc.StartTime))) AS Secs FROM schedule sc
  WHERE sc.SchedDate BETWEEN ${p.from} AND ${p.to} AND sc.SchedType = 1 AND sc.ProvNum > 0 AND sc.StopTime > sc.StartTime
  GROUP BY sc.SchedDate, sc.ProvNum) s ON s.D = k.D AND s.ProvNum = k.ProvNum
LEFT JOIN (SELECT DATE(a.AptDateTime) AS D, pl.ProvNum, ROUND(SUM(${PROD}), 2) AS Prod FROM appointment a
  JOIN procedurelog pl ON pl.AptNum = a.AptNum AND pl.ProcStatus IN (1, 2)
  WHERE a.AptDateTime >= ${p.from} AND a.AptDateTime < DATE_ADD(${p.to}, INTERVAL 1 DAY) AND a.AptStatus IN (1, 2)
  GROUP BY DATE(a.AptDateTime), pl.ProvNum) w ON w.D = k.D AND w.ProvNum = k.ProvNum
ORDER BY k.D, pv.IsSecondary, pv.ItemOrder, pv.ProvNum`,
    post: (rows) => rows.map((r) => ({ Date: dateOnly(r.Date), ...goalRow(r) })),
  },

  // Issue #79 (Practice Numbers: production per staff hour). Totals only: no names, no per-person hours.
  staff_hours: {
    category: "production",
    description:
      "Hours worked per day from Open Dental's time clock, 'from' to 'to': clock-in periods that ended at home or at lunch (breaks aren't counted, as on Open Dental's time card), plus each period's adjustment and the day's manual time adjustments. Periods still open are left out. One row per day: Date, Hours, Employees (how many clocked in). Totals only.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    columns: ["Date", "Hours", "Employees"],
    sql: (p) => `SELECT t.D AS Date, ROUND(SUM(t.Secs) / 3600, 2) AS Hours, COUNT(DISTINCT t.Emp) AS Employees
FROM (${clockTime(p)}) t
GROUP BY t.D ORDER BY t.D`,
    post: (rows) => rows.map((r) => ({ Date: dateOnly(r.Date), Hours: round2(Number(r.Hours || 0)), Employees: Number(r.Employees || 0) })),
  },

  // Issue #75 (Daysheet, Morning huddle): Ryan's block scheduling. Production and filling blocks
  // are blockouts (Ryan, 2026-12-02: PRODUCTION and FILLS/EXT); hygiene is a hygienist's own time.
  next_openings: {
    category: "schedule",
    description:
      "The next open times from 'from' (default today; not before now) for 'days' days (default 60, at most 120). production / filling: time inside a blockout of the production_types / filling_types (default PRODUCTION / FILLS/EXT) with no appointment over it, at least block_minutes long (default 30). hygiene: time in a hygienist's scheduled hours in their operatory with no appointment and no blockout, at least hygiene_minutes long (default 60). The first 'count' (default 3) of each kind. No patient data.",
    params: {
      from: { type: "date" },
      days: { type: "int", default: 60 },
      production_types: { type: "names", default: ["PRODUCTION"] },
      filling_types: { type: "names", default: ["FILLS/EXT"] },
      block_minutes: { type: "int", default: 30 },
      hygiene_minutes: { type: "int", default: 60 },
      count: { type: "int", default: 3 },
    },
    columns: ["Kind", "Date", "Start", "End", "Minutes", "OpNum", "ProvNum"],
    sql: (p) => {
      const from = p.from || "CURDATE()";
      const to = `DATE_ADD(${from}, INTERVAL ${Math.min(Math.max(Number(p.days), 1), 120)} DAY)`;
      return `SELECT NOW() AS Now_, 'B' AS T, sc.SchedDate AS D, sc.StartTime AS S, sc.StopTime AS E, so.OperatoryNum AS Op, op.ProvDentist AS ProvNum, d.ItemName AS BlockType
FROM schedule sc
JOIN scheduleop so ON so.ScheduleNum = sc.ScheduleNum
JOIN operatory op ON op.OperatoryNum = so.OperatoryNum
LEFT JOIN definition d ON d.DefNum = sc.BlockoutType
WHERE sc.SchedType = 2 AND sc.SchedDate >= ${from} AND sc.SchedDate < ${to}
UNION ALL
SELECT NOW(), 'A', DATE(a.AptDateTime), TIME(a.AptDateTime), ADDTIME(TIME(a.AptDateTime), SEC_TO_TIME(LENGTH(a.Pattern) * 300)), a.Op, a.ProvNum, ''
FROM appointment a
WHERE a.AptStatus IN (1, 2, 4) AND a.AptDateTime >= ${from} AND a.AptDateTime < ${to}
UNION ALL
SELECT NOW(), 'H', sc.SchedDate, sc.StartTime, sc.StopTime, COALESCE(so.OperatoryNum, op.OperatoryNum), sc.ProvNum, ''
FROM schedule sc
JOIN provider pv ON pv.ProvNum = sc.ProvNum AND pv.IsSecondary = 1
LEFT JOIN scheduleop so ON so.ScheduleNum = sc.ScheduleNum
LEFT JOIN operatory op ON so.ScheduleNum IS NULL AND op.ProvHygienist = sc.ProvNum AND op.IsHidden = 0
WHERE sc.SchedType = 1 AND sc.StopTime > sc.StartTime AND sc.SchedDate >= ${from} AND sc.SchedDate < ${to}`;
    },
    post: (rows, raw) => nextOpenings(rows, raw),
  },

  // Issue #82 (Practice Numbers, owner only): labour cost by job title. Staff, never patients;
  // first names only, so the owner can tell who is who.
  staff_hours_by_employee: {
    category: "production",
    description:
      "Hours each employee worked from 'from' to 'to', from Open Dental's time clock (as staff_hours: home and lunch periods plus adjustments). EmployeeNum, FName (first name only), IsHidden, Hours. For the owner's labour-cost view; never shows patients.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    columns: ["EmployeeNum", "FName", "IsHidden", "Hours"],
    sql: (p) => `SELECT e.EmployeeNum, e.FName, e.IsHidden, ROUND(SUM(t.Secs) / 3600, 2) AS Hours
FROM (${clockTime(p)}) t
JOIN employee e ON e.EmployeeNum = t.Emp
GROUP BY e.EmployeeNum, e.FName, e.IsHidden
ORDER BY Hours DESC, e.EmployeeNum`,
    post: (rows) => rows.map((r) => ({ EmployeeNum: Number(r.EmployeeNum), FName: r.FName, IsHidden: truthy(r.IsHidden), Hours: round2(Number(r.Hours || 0)) })),
  },

  // Issue #82: of the treatment planned in a period, how much was done, is booked, or isn't.
  case_acceptance: {
    category: "production",
    description:
      "Treatment planned from 'from' to 'to' (by the date it was planned, DateTP), by provider: Planned (count and $), and of that: Completed, SameDay (completed the day it was planned, e.g. charted straight to complete), Scheduled (still planned, on a scheduled appointment), and Unscheduled, split as in plan_status into UnscheduledSchedule (planned before the patient's last visit, so presented) and UnscheduledDiscuss. Deleted plans aren't counted. Hygiene codes left out (hygiene_codes). Optional providers (ProvNums). Totals per provider only.",
    params: {
      from: { type: "date", required: true },
      to: { type: "date", required: true },
      providers: { type: "ids" },
      hygiene_codes: { type: "codes", default: DEFAULT_HYGIENE_CODES },
      // #111: only patients whose plan total in the range (non-hygiene, all providers) is at
      // least this much; and one row per month planned (Month first, no provider columns).
      min_amount: { type: "money" },
      by: { type: enumType("provider", "month"), default: "provider" },
    },
    columnsFor: (p) =>
      p.by === "month"
        ? ["Month", "Planned", "PlannedAmount", "Completed", "CompletedAmount", "SameDay", "SameDayAmount", "Scheduled", "ScheduledAmount", "Unscheduled", "UnscheduledAmount", "UnscheduledSchedule", "UnscheduledDiscuss"]
        : null,
    columns: ["ProvNum", "Provider", "Planned", "PlannedAmount", "Completed", "CompletedAmount", "SameDay", "SameDayAmount", "Scheduled", "ScheduledAmount", "Unscheduled", "UnscheduledAmount", "UnscheduledSchedule", "UnscheduledDiscuss"],
    sql: (p) => `SELECT ${p.by === "month" ? "x.Month" : "x.ProvNum, pr.Abbr AS Provider"}, COUNT(*) AS Planned, ROUND(SUM(x.Fee), 2) AS PlannedAmount,
  SUM(x.St = 'C') AS Completed, ROUND(SUM(IF(x.St = 'C', x.Fee, 0)), 2) AS CompletedAmount,
  SUM(x.St = 'C' AND x.SameDay) AS SameDay, ROUND(SUM(IF(x.St = 'C' AND x.SameDay, x.Fee, 0)), 2) AS SameDayAmount,
  SUM(x.St = 'S') AS Scheduled, ROUND(SUM(IF(x.St = 'S', x.Fee, 0)), 2) AS ScheduledAmount,
  SUM(x.St = 'U') AS Unscheduled, ROUND(SUM(IF(x.St = 'U', x.Fee, 0)), 2) AS UnscheduledAmount,
  SUM(x.St = 'U' AND x.Presented) AS UnscheduledSchedule, SUM(x.St = 'U' AND NOT x.Presented) AS UnscheduledDiscuss
FROM (SELECT pl.ProvNum, DATE_FORMAT(pl.DateTP, '%Y-%m') AS Month, ${PROD} AS Fee, (pl.ProcStatus = 2 AND pl.ProcDate = pl.DateTP) AS SameDay,
    CASE WHEN pl.ProcStatus = 2 THEN 'C' WHEN a.AptNum IS NOT NULL THEN 'S' ELSE 'U' END AS St,
    (lv.LastVisit IS NOT NULL AND pl.DateTP < lv.LastVisit) AS Presented
  FROM procedurelog pl
  JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
  JOIN patient p ON p.PatNum = pl.PatNum AND p.PatStatus <> 4
  LEFT JOIN appointment a ON pl.AptNum > 0 AND a.AptNum = pl.AptNum AND a.AptStatus = 1
  LEFT JOIN (SELECT v.PatNum, MAX(v.ProcDate) AS LastVisit FROM procedurelog v
    WHERE v.ProcStatus = 2 AND v.ProcDate < CURDATE()
      AND v.PatNum IN (SELECT w.PatNum FROM procedurelog w WHERE w.DateTP BETWEEN ${p.from} AND ${p.to})
    GROUP BY v.PatNum) lv ON lv.PatNum = pl.PatNum
  WHERE pl.DateTP BETWEEN ${p.from} AND ${p.to} AND pl.ProcStatus IN (1, 2)
    AND pc.ProcCode NOT IN (${p.hygiene_codes})${and(p.providers && `pl.ProvNum IN (${p.providers})`)}${and(
      p.min_amount != null &&
        `pl.PatNum IN (SELECT t.PatNum FROM (SELECT pl3.PatNum FROM procedurelog pl3 JOIN procedurecode pc3 ON pc3.CodeNum = pl3.CodeNum
      WHERE pl3.DateTP BETWEEN ${p.from} AND ${p.to} AND pl3.ProcStatus IN (1, 2) AND pc3.ProcCode NOT IN (${p.hygiene_codes})
      GROUP BY pl3.PatNum HAVING SUM(pl3.ProcFee * (pl3.UnitQty + pl3.BaseUnits)) >= ${p.min_amount}) t)`
    )}) x
${p.by === "month" ? "GROUP BY x.Month\nORDER BY x.Month" : "LEFT JOIN provider pr ON pr.ProvNum = x.ProvNum\nGROUP BY x.ProvNum, pr.Abbr\nORDER BY PlannedAmount DESC"}`,
    post: (rows, p) =>
      rows.map((r) => {
        const head = p && p.by === "month" ? ["Month"] : ["ProvNum", "Provider"];
        const o = p && p.by === "month" ? { Month: String(r.Month) } : { ProvNum: Number(r.ProvNum), Provider: r.Provider };
        for (const k of ["Planned", "Completed", "SameDay", "Scheduled", "Unscheduled", "UnscheduledSchedule", "UnscheduledDiscuss"]) o[k] = Number(r[k] || 0);
        for (const k of ["PlannedAmount", "CompletedAmount", "SameDayAmount", "ScheduledAmount", "UnscheduledAmount"]) o[k] = round2(Number(r[k] || 0));
        return Object.fromEntries([...head, "Planned", "PlannedAmount", "Completed", "CompletedAmount", "SameDay", "SameDayAmount", "Scheduled", "ScheduledAmount", "Unscheduled", "UnscheduledAmount", "UnscheduledSchedule", "UnscheduledDiscuss"].map((k) => [k, o[k]]));
      }),
  },

  // Issue #82: where new patients come from. Never a patient's or private person's name: a
  // referral by a patient is "Patient referral"; a person who isn't a doctor is "Other person".
  new_patients_by_source: {
    category: "patients",
    description:
      "New patients (first visit from 'from' to 'to') by their first 'referred from' source: Source, Patients, and Production (their completed production since their first visit). Sources are named only when they're a source (e.g. WORD OF MOUTH, Facebook) or a referring doctor; a patient who referred is 'Patient referral', another person 'Other person', no referral 'Unknown'. Totals only.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    columns: ["Source", "Patients", "Production"],
    sql: (p) => `SELECT s.Source, COUNT(*) AS Patients, ROUND(SUM(s.Prod), 2) AS Production
FROM (SELECT p.PatNum, ${NP_SOURCE} AS Source,
    (SELECT IFNULL(SUM(${PROD}), 0) FROM procedurelog pl WHERE pl.PatNum = p.PatNum AND pl.ProcStatus = 2 AND pl.ProcDate >= p.DateFirstVisit) AS Prod
  FROM patient p
  ${NP_SOURCE_JOIN}
  WHERE p.DateFirstVisit BETWEEN ${p.from} AND ${p.to} AND p.PatStatus <> 4) s
GROUP BY s.Source
ORDER BY Patients DESC, s.Source`,
    post: (rows) => rows.map((r) => ({ Source: r.Source, Patients: Number(r.Patients || 0), Production: round2(Number(r.Production || 0)) })),
  },

  // ---- Practice Numbers, Patients tab (#95). Counts and totals only, never names. ----
  // A new patient: DateFirstVisit in the range, PatStatus <> 4 (deleted), as new_patients_by_source.
  new_patients_by_month: {
    category: "patients",
    description:
      "New patients (first visit from 'from' to 'to') per month and referral source: Month (YYYY-MM), Source (as new_patients_by_source: sources and referring doctors by name, 'Patient referral', 'Other person', 'Unknown'), Patients. Counts only.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    columns: ["Month", "Source", "Patients"],
    sql: (p) => `SELECT DATE_FORMAT(p.DateFirstVisit, '%Y-%m') AS Month, ${NP_SOURCE} AS Source, COUNT(*) AS Patients
FROM patient p
${NP_SOURCE_JOIN}
WHERE p.DateFirstVisit BETWEEN ${p.from} AND ${p.to} AND p.PatStatus <> 4
GROUP BY Month, Source
ORDER BY Month, Patients DESC, Source`,
    post: (rows) => rows.map((r) => ({ Month: r.Month, Source: r.Source, Patients: Number(r.Patients || 0) })),
  },

  new_patient_retention: {
    category: "patients",
    description:
      "Did new patients (first visit from 'from' to 'to') come back within 'months' (default 6) after their first visit day? NewPatients; ReturnedHygiene (a completed D1110, D1120, D4346 or D4910 after the first visit day, within months); ReturnedAny (any completed appointment after it, within months); BookedNow (a scheduled appointment from today on); NotEligibleYet (first visit less than months ago, so their window hasn't ended); Eligible, and ReturnedHygieneEligible / ReturnedAnyEligible among those, for a fair rate. Counts only.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true }, months: { type: "int", default: 6 } },
    columns: ["NewPatients", "ReturnedHygiene", "ReturnedAny", "BookedNow", "NotEligibleYet", "Eligible", "ReturnedHygieneEligible", "ReturnedAnyEligible", "Months"],
    sql: (p) => {
      const m = Math.min(Math.max(Number(p.months) || 6, 1), 36);
      return `SELECT COUNT(*) AS NewPatients, SUM(x.Hyg) AS ReturnedHygiene, SUM(x.Any_) AS ReturnedAny, SUM(x.Booked) AS BookedNow,
  SUM(NOT x.Elig) AS NotEligibleYet, SUM(x.Elig) AS Eligible, SUM(x.Elig AND x.Hyg) AS ReturnedHygieneEligible, SUM(x.Elig AND x.Any_) AS ReturnedAnyEligible, ${m} AS Months
FROM (SELECT p.PatNum, (DATE_ADD(p.DateFirstVisit, INTERVAL ${m} MONTH) <= CURDATE()) AS Elig,
    EXISTS (SELECT 1 FROM procedurelog pl JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
      WHERE pl.PatNum = p.PatNum AND pl.ProcStatus = 2 AND pc.ProcCode IN (${REAPPOINT_CODES})
        AND pl.ProcDate > p.DateFirstVisit AND pl.ProcDate <= DATE_ADD(p.DateFirstVisit, INTERVAL ${m} MONTH)) AS Hyg,
    EXISTS (SELECT 1 FROM appointment a WHERE a.PatNum = p.PatNum AND a.AptStatus = 2
      AND a.AptDateTime >= DATE_ADD(p.DateFirstVisit, INTERVAL 1 DAY) AND a.AptDateTime < DATE_ADD(DATE_ADD(p.DateFirstVisit, INTERVAL ${m} MONTH), INTERVAL 1 DAY)) AS Any_,
    EXISTS (SELECT 1 FROM appointment a WHERE a.PatNum = p.PatNum AND a.AptStatus = 1 AND a.AptDateTime >= CURDATE()) AS Booked
  FROM patient p
  WHERE p.DateFirstVisit BETWEEN ${p.from} AND ${p.to} AND p.PatStatus <> 4) x`;
    },
    post: (rows) => rows.map((r) => Object.fromEntries(["NewPatients", "ReturnedHygiene", "ReturnedAny", "BookedNow", "NotEligibleYet", "Eligible", "ReturnedHygieneEligible", "ReturnedAnyEligible", "Months"].map((k) => [k, Number(r[k] || 0)]))),
  },

  new_patients_by_provider: {
    category: "patients",
    description:
      "New patients (first visit from 'from' to 'to') by the provider of the first visit (the one with the most completed production that day; ties to the lowest ProvNum; ProvNum 0 'None' if nothing was completed): ProvNum, Provider, IsHygienist, Patients, FirstVisitProduction (completed that day), Production (completed since the first visit). Totals only.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    columns: ["ProvNum", "Provider", "IsHygienist", "Patients", "FirstVisitProduction", "Production"],
    sql: (p) => `SELECT IFNULL(x.ProvNum, 0) AS ProvNum, IFNULL(pr.Abbr, 'None') AS Provider, IFNULL(pr.IsSecondary, 0) AS IsHygienist,
  COUNT(*) AS Patients, ROUND(SUM(x.FirstProd), 2) AS FirstVisitProduction, ROUND(SUM(x.Prod), 2) AS Production
FROM (SELECT p.PatNum,
    (SELECT pl.ProvNum FROM procedurelog pl WHERE pl.PatNum = p.PatNum AND pl.ProcStatus = 2 AND pl.ProcDate = p.DateFirstVisit
      GROUP BY pl.ProvNum ORDER BY SUM(${PROD}) DESC, pl.ProvNum LIMIT 1) AS ProvNum,
    (SELECT IFNULL(SUM(${PROD}), 0) FROM procedurelog pl WHERE pl.PatNum = p.PatNum AND pl.ProcStatus = 2 AND pl.ProcDate = p.DateFirstVisit) AS FirstProd,
    (SELECT IFNULL(SUM(${PROD}), 0) FROM procedurelog pl WHERE pl.PatNum = p.PatNum AND pl.ProcStatus = 2 AND pl.ProcDate >= p.DateFirstVisit) AS Prod
  FROM patient p
  WHERE p.DateFirstVisit BETWEEN ${p.from} AND ${p.to} AND p.PatStatus <> 4) x
LEFT JOIN provider pr ON pr.ProvNum = x.ProvNum
GROUP BY IFNULL(x.ProvNum, 0), pr.Abbr, pr.IsSecondary
ORDER BY Patients DESC, ProvNum`,
    post: (rows) =>
      rows.map((r) => ({ ProvNum: Number(r.ProvNum), Provider: r.Provider, IsHygienist: truthy(r.IsHygienist), Patients: Number(r.Patients || 0), FirstVisitProduction: round2(Number(r.FirstVisitProduction || 0)), Production: round2(Number(r.Production || 0)) })),
  },

  new_patient_acceptance: {
    category: "production",
    description:
      "Case acceptance for new patients (first visit from 'from' to 'to'): treatment planned from their first visit to 30 days after it, office totals, with case_acceptance's definitions: Patients (new patients with any plan), Planned, Completed (SameDay), Scheduled, Unscheduled split into UnscheduledSchedule (presented) / UnscheduledDiscuss; counts and $. Hygiene codes left out (hygiene_codes).",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true }, hygiene_codes: { type: "codes", default: DEFAULT_HYGIENE_CODES } },
    columns: ["Patients", "Planned", "PlannedAmount", "Completed", "CompletedAmount", "SameDay", "SameDayAmount", "Scheduled", "ScheduledAmount", "Unscheduled", "UnscheduledAmount", "UnscheduledSchedule", "UnscheduledDiscuss"],
    sql: (p) => `SELECT COUNT(DISTINCT x.PatNum) AS Patients, COUNT(*) AS Planned, ROUND(SUM(x.Fee), 2) AS PlannedAmount,
  SUM(x.St = 'C') AS Completed, ROUND(SUM(IF(x.St = 'C', x.Fee, 0)), 2) AS CompletedAmount,
  SUM(x.St = 'C' AND x.SameDay) AS SameDay, ROUND(SUM(IF(x.St = 'C' AND x.SameDay, x.Fee, 0)), 2) AS SameDayAmount,
  SUM(x.St = 'S') AS Scheduled, ROUND(SUM(IF(x.St = 'S', x.Fee, 0)), 2) AS ScheduledAmount,
  SUM(x.St = 'U') AS Unscheduled, ROUND(SUM(IF(x.St = 'U', x.Fee, 0)), 2) AS UnscheduledAmount,
  SUM(x.St = 'U' AND x.Presented) AS UnscheduledSchedule, SUM(x.St = 'U' AND NOT x.Presented) AS UnscheduledDiscuss
FROM (SELECT pl.PatNum, ${PROD} AS Fee, (pl.ProcStatus = 2 AND pl.ProcDate = pl.DateTP) AS SameDay,
    CASE WHEN pl.ProcStatus = 2 THEN 'C' WHEN a.AptNum IS NOT NULL THEN 'S' ELSE 'U' END AS St,
    (lv.LastVisit IS NOT NULL AND pl.DateTP < lv.LastVisit) AS Presented
  FROM patient p
  JOIN procedurelog pl ON pl.PatNum = p.PatNum AND pl.ProcStatus IN (1, 2)
    AND pl.DateTP BETWEEN p.DateFirstVisit AND DATE_ADD(p.DateFirstVisit, INTERVAL 30 DAY)
  JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
  LEFT JOIN appointment a ON pl.AptNum > 0 AND a.AptNum = pl.AptNum AND a.AptStatus = 1
  LEFT JOIN (SELECT v.PatNum, MAX(v.ProcDate) AS LastVisit FROM procedurelog v
    WHERE v.ProcStatus = 2 AND v.ProcDate < CURDATE()
      AND v.PatNum IN (SELECT w.PatNum FROM patient w WHERE w.DateFirstVisit BETWEEN ${p.from} AND ${p.to})
    GROUP BY v.PatNum) lv ON lv.PatNum = pl.PatNum
  WHERE p.DateFirstVisit BETWEEN ${p.from} AND ${p.to} AND p.PatStatus <> 4
    AND pc.ProcCode NOT IN (${p.hygiene_codes})) x`,
    post: (rows) =>
      rows.map((r) => {
        const o = {};
        for (const k of ["Patients", "Planned", "Completed", "SameDay", "Scheduled", "Unscheduled", "UnscheduledSchedule", "UnscheduledDiscuss"]) o[k] = Number(r[k] || 0);
        for (const k of ["PlannedAmount", "CompletedAmount", "SameDayAmount", "ScheduledAmount", "UnscheduledAmount"]) o[k] = round2(Number(r[k] || 0));
        return Object.fromEntries(["Patients", "Planned", "PlannedAmount", "Completed", "CompletedAmount", "SameDay", "SameDayAmount", "Scheduled", "ScheduledAmount", "Unscheduled", "UnscheduledAmount", "UnscheduledSchedule", "UnscheduledDiscuss"].map((k) => [k, o[k]]));
      }),
  },

  patients_seen: {
    category: "patients",
    description:
      "Distinct patients with a completed appointment from 'from' to 'to' (Patients) and completed appointments (Visits): visits per patient = Visits / Patients. Unlike adding up visit_counts' daily Patients, a patient counts once for the whole range. Counts only.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true } },
    columns: ["Patients", "Visits"],
    sql: (p) => `SELECT COUNT(DISTINCT a.PatNum) AS Patients, COUNT(*) AS Visits
FROM appointment a
JOIN patient p ON p.PatNum = a.PatNum AND p.PatStatus <> 4
WHERE a.AptStatus = 2 AND a.AptDateTime >= ${p.from} AND a.AptDateTime < DATE_ADD(${p.to}, INTERVAL 1 DAY)`,
    post: (rows) => rows.map((r) => ({ Patients: Number(r.Patients || 0), Visits: Number(r.Visits || 0) })),
  },

  // #95, Ryan's focus for 2027: patients coming and leaving. A visit is a completed appointment.
  patient_flow: {
    category: "patients",
    description:
      "Patients coming and going, one row per month from 'from' to 'to' (at most 36 months), with an active patient = a completed visit in the last lapse_months (default 18; 12 or 24 also common). Active (at the month's end), New (first visit that month), Returned (a visit that month after a gap longer than lapse_months, so they had counted as lost), Lost (their last visit turned lapse_months old that month, with no scheduled appointment after it), Net = New + Returned - Lost. Deleted patients left out. Open Dental keeps no history of status changes, so inactivations aren't counted. Counts only.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true }, lapse_months: { type: "int", default: 18 } },
    columns: ["Month", "Active", "New", "Returned", "Lost", "Net", "LapseMonths"],
    sql: (p) => {
      const L = Math.min(Math.max(Number(p.lapse_months) || 18, 1), 60);
      // One short query for any range (#99): the months are a small table, and each count is a
      // subquery on that month's row, so the SQL no longer grows with every month.
      const months = monthsBetween(p.from, p.to)
        .map((ms, i) => {
          const [y, m] = ms.split("-").map(Number);
          const nx = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
          return i ? `SELECT '${ms}', '${nx}'` : `SELECT '${ms}' AS ms, '${nx}' AS nx`;
        })
        .join(" UNION ALL ");
      const done = (a) => `${a}.AptStatus = 2 AND ${a}.PatNum IN (SELECT PatNum FROM patient WHERE PatStatus <> 4)`;
      return `SELECT LEFT(m.ms, 7) AS Month,
  (SELECT COUNT(DISTINCT a.PatNum) FROM appointment a WHERE ${done("a")} AND a.AptDateTime < m.nx AND a.AptDateTime >= DATE_SUB(m.nx, INTERVAL ${L} MONTH)) AS Active,
  (SELECT COUNT(*) FROM patient p WHERE p.DateFirstVisit >= m.ms AND p.DateFirstVisit < m.nx AND p.PatStatus <> 4) AS New_,
  (SELECT COUNT(DISTINCT a.PatNum) FROM appointment a WHERE ${done("a")} AND a.AptDateTime >= m.ms AND a.AptDateTime < m.nx
    AND NOT EXISTS (SELECT 1 FROM appointment b WHERE b.PatNum = a.PatNum AND b.AptStatus = 2 AND b.AptDateTime >= m.ms AND b.AptDateTime < a.AptDateTime)
    AND (SELECT MAX(c.AptDateTime) FROM appointment c WHERE c.PatNum = a.PatNum AND c.AptStatus = 2 AND c.AptDateTime < m.ms) < DATE_SUB(a.AptDateTime, INTERVAL ${L} MONTH)) AS Returned,
  (SELECT COUNT(DISTINCT a.PatNum) FROM appointment a WHERE ${done("a")}
    AND a.AptDateTime >= DATE_SUB(m.ms, INTERVAL ${L} MONTH) AND a.AptDateTime < DATE_SUB(m.nx, INTERVAL ${L} MONTH)
    AND NOT EXISTS (SELECT 1 FROM appointment b WHERE b.PatNum = a.PatNum AND b.AptStatus = 2 AND b.AptDateTime > a.AptDateTime AND b.AptDateTime < m.nx)
    AND NOT EXISTS (SELECT 1 FROM appointment c WHERE c.PatNum = a.PatNum AND c.AptStatus = 1 AND c.AptDateTime > a.AptDateTime)) AS Lost,
  ${L} AS LapseMonths
FROM (${months}) m`;
    },
    post: (rows) =>
      rows
        .map((r) => {
          const n = (k) => Number(r[k] || 0);
          return { Month: r.Month, Active: n("Active"), New: n("New_"), Returned: n("Returned"), Lost: n("Lost"), Net: n("New_") + n("Returned") - n("Lost"), LapseMonths: n("LapseMonths") };
        })
        .sort((a, b) => a.Month.localeCompare(b.Month)),
  },

  // Issue #82: production per patient visit and per doctor visit.
  visit_counts: {
    category: "production",
    description:
      "Completed visits per day from 'from' to 'to': the office (ProvNum 0, Provider 'Office': completed appointments and distinct patients), and per provider (appointments with a procedure that provider completed). Visits, Patients, IsHygienist. Optional providers (ProvNums) limits the provider rows. Divide production_by_day / production_by_provider by these for production per visit.",
    params: { from: { type: "date", required: true }, to: { type: "date", required: true }, providers: { type: "ids" } },
    columns: ["Date", "ProvNum", "Provider", "IsHygienist", "Visits", "Patients"],
    sql: (p) => `SELECT DATE(a.AptDateTime) AS Date, 0 AS ProvNum, 'Office' AS Provider, 0 AS IsHygienist, 0 AS Ord,
  COUNT(*) AS Visits, COUNT(DISTINCT a.PatNum) AS Patients
FROM appointment a
WHERE a.AptStatus = 2 AND a.AptDateTime >= ${p.from} AND a.AptDateTime < DATE_ADD(${p.to}, INTERVAL 1 DAY)
GROUP BY DATE(a.AptDateTime)
UNION ALL
SELECT DATE(a.AptDateTime), pl.ProvNum, pr.Abbr, pr.IsSecondary, 1,
  COUNT(DISTINCT a.AptNum), COUNT(DISTINCT a.PatNum)
FROM appointment a
JOIN procedurelog pl ON pl.AptNum = a.AptNum AND pl.ProcStatus = 2
LEFT JOIN provider pr ON pr.ProvNum = pl.ProvNum
WHERE a.AptStatus = 2 AND a.AptDateTime >= ${p.from} AND a.AptDateTime < DATE_ADD(${p.to}, INTERVAL 1 DAY)${and(p.providers && `pl.ProvNum IN (${p.providers})`)}
GROUP BY DATE(a.AptDateTime), pl.ProvNum, pr.Abbr, pr.IsSecondary
ORDER BY Date, Ord, ProvNum`,
    post: (rows) =>
      rows.map((r) => ({ Date: dateOnly(r.Date), ProvNum: Number(r.ProvNum), Provider: r.Provider, IsHygienist: truthy(r.IsHygienist), Visits: Number(r.Visits || 0), Patients: Number(r.Patients || 0) })),
  },

  unsigned_notes: {
    category: "patients",
    description:
      "Completed procedures and group notes whose latest procedure note is not signed, in the last 'days' days (or from/to). count_only=true gives just the number.",
    params: {
      from: { type: "date" },
      to: { type: "date" },
      days: { type: "int", default: 90 },
      provider: { type: "id" },
      count_only: { type: enumType("true", "false"), default: "false" },
      limit: { type: "int", default: 500 },
    },
    columns: ["ProcNum", "PatNum", "LName", "FName", "ProcDate", "ProcCode", "Provider"],
    columnsFor: (p) => (p.count_only === "true" ? ["UnsignedNotes"] : null),
    sql: (p) => {
      const range = p.from
        ? `pl.ProcDate BETWEEN ${p.from} AND ${p.to || "CURDATE()"}`
        : `pl.ProcDate >= DATE_SUB(CURDATE(), INTERVAL ${Math.min(Math.max(Number(p.days), 1), 3650)} DAY)${p.to ? ` AND pl.ProcDate <= ${p.to}` : ""}`;
      const from = `FROM procedurelog pl
JOIN procnote pn ON pn.ProcNoteNum = (SELECT MAX(pn2.ProcNoteNum) FROM procnote pn2 WHERE pn2.ProcNum = pl.ProcNum)
JOIN patient p ON p.PatNum = pl.PatNum
JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
LEFT JOIN provider pr ON pr.ProvNum = pl.ProvNum
WHERE pl.ProcStatus IN (2, 3) AND pn.Signature = '' AND pn.Note <> '' AND ${range}${and(p.provider && `pl.ProvNum = ${p.provider}`)}`;
      return p.count_only === "true"
        ? `SELECT COUNT(*) AS UnsignedNotes ${from}`
        : `SELECT pl.ProcNum, pl.PatNum, p.LName, p.FName, pl.ProcDate, pc.ProcCode, pc.Descript, pl.ProvNum, pr.Abbr AS Provider, pn.EntryDateTime AS NoteEntered
${from}
ORDER BY pl.ProcDate, pl.ProcNum LIMIT ${cap(p.limit)}`;
    },
    post: (rows, p) =>
      p.count_only === "true"
        ? rows.map((r) => ({ UnsignedNotes: Number(r.UnsignedNotes || 0) }))
        : rows.map((r) => ({ ...r, ProcDate: dateOnly(r.ProcDate), NoteEntered: String(r.NoteEntered || "").replace("T", " ").slice(0, 19) })),
  },

  // Code cleanup: treatment-planned procedures with given codes, for od_swap_planned_codes /
  // od_remove_planned_procedure. Numbers and codes only (no names).
  planned_procs_with_codes: {
    category: "chart",
    description:
      "Cleanup list: treatment-planned (TP) procedures with any of the given codes. Optional from_date / before limit the procedure date; appointment = future (on a scheduled appointment today or later), none (not on an appointment), other (on a past, broken or unscheduled appointment) or any. Each row shows the other planned codes and the codes completed on the same tooth since then, to help decide what is stale. Use count_only for totals per code.",
    params: {
      codes: { type: "codes", required: true },
      from_date: { type: "date" },
      before: { type: "date" },
      appointment: { type: enumType("any", "future", "none", "other"), default: "any" },
      count_only: { type: enumType("true", "false"), default: "false" },
      limit: { type: "int", default: 1000 },
    },
    sql: (p) => {
      const future = "(a.AptNum IS NOT NULL AND a.AptStatus = 1 AND a.AptDateTime >= CURDATE())";
      const apptFilter = { any: "", future, none: "pl.AptNum = 0", other: `pl.AptNum > 0 AND NOT ${future}` }[p.appointment] || "";
      const from = `FROM procedurelog pl
JOIN procedurecode pc ON pc.CodeNum = pl.CodeNum
LEFT JOIN appointment a ON a.AptNum = pl.AptNum AND pl.AptNum > 0
WHERE pl.ProcStatus = 1 AND pc.ProcCode IN (${p.codes})${and(p.from_date && `pl.ProcDate >= ${p.from_date}`)}${and(p.before && `pl.ProcDate < ${p.before}`)}${and(apptFilter)}`;
      if (p.count_only === "true") {
        return `SELECT pc.ProcCode, COUNT(*) AS Planned, COUNT(DISTINCT pl.PatNum) AS Patients,
  SUM(${future}) AS OnFutureAppt, SUM(pl.AptNum = 0) AS NoAppt, SUM(pl.AptNum > 0 AND NOT ${future}) AS OtherAppt,
  MIN(pl.ProcDate) AS Earliest, MAX(pl.ProcDate) AS Latest
${from}
GROUP BY pc.ProcCode ORDER BY pc.ProcCode`;
      }
      return `SELECT pl.ProcNum, pl.PatNum, pc.ProcCode, pl.ProcDate, pl.ToothNum, pl.Surf, pl.ToothRange, pl.ProcFee,
  pl.AptNum, a.AptDateTime, a.AptStatus,
  (SELECT GROUP_CONCAT(DISTINCT c2.ProcCode) FROM procedurelog o JOIN procedurecode c2 ON c2.CodeNum = o.CodeNum
    WHERE o.PatNum = pl.PatNum AND o.ProcStatus = 1 AND o.ProcNum <> pl.ProcNum AND pl.ToothNum <> '' AND o.ToothNum = pl.ToothNum) AS OtherPlannedOnTooth,
  (SELECT GROUP_CONCAT(DISTINCT c3.ProcCode) FROM procedurelog d JOIN procedurecode c3 ON c3.CodeNum = d.CodeNum
    WHERE d.PatNum = pl.PatNum AND d.ProcStatus = 2 AND d.ProcDate >= pl.ProcDate AND pl.ToothNum <> '' AND d.ToothNum = pl.ToothNum) AS DoneOnToothSince
${from}
ORDER BY pl.ProcDate, pl.ProcNum LIMIT ${Math.min(Math.max(Number(p.limit), 1), 5000)}`;
    },
  },

  // dental-office-suite#6: Treatment Planner's packages and code bundles, from the buttons
  // the office set up in Open Dental's Chart module. Office settings only, no patient data.
  procedure_buttons: {
    category: "chart",
    description:
      "The office's visible procedure buttons (Chart module), in order: Category, Description, Codes (the procedure codes the button adds, in order) and AutoCodes (each auto code on the button with its codes; Open Dental picks one by tooth and surfaces). Hidden categories and hidden auto codes are left out. Office settings only.",
    params: {},
    columns: ["Category", "Description", "Codes", "AutoCodes"],
    sql: () => `SELECT d.ItemName AS Category, d.ItemOrder AS CatOrder, pb.ProcButtonNum, pb.Description, pb.ItemOrder AS BtnOrder,
  pbi.ItemOrder AS ItemOrder, pbi.ProcButtonItemNum, pc.ProcCode, ac.AutoCodeNum, ac.Description AS AutoCode, aci.AutoCodeItemNum, pc2.ProcCode AS AutoProcCode
FROM procbutton pb
JOIN definition d ON d.DefNum = pb.Category AND d.Category = 26 AND d.IsHidden = 0
LEFT JOIN procbuttonitem pbi ON pbi.ProcButtonNum = pb.ProcButtonNum
LEFT JOIN procedurecode pc ON pbi.CodeNum > 0 AND pc.CodeNum = pbi.CodeNum
LEFT JOIN autocode ac ON pbi.AutoCodeNum > 0 AND ac.AutoCodeNum = pbi.AutoCodeNum AND ac.IsHidden = 0
LEFT JOIN autocodeitem aci ON aci.AutoCodeNum = ac.AutoCodeNum
LEFT JOIN procedurecode pc2 ON pc2.CodeNum = aci.CodeNum
ORDER BY d.ItemOrder, d.ItemName, pb.ItemOrder, pb.ProcButtonNum, pbi.ItemOrder, pbi.ProcButtonItemNum, aci.AutoCodeItemNum`,
    post: (rows) => {
      const buttons = new Map();
      for (const r of rows) {
        const k = Number(r.ProcButtonNum);
        if (!buttons.has(k)) buttons.set(k, { Category: r.Category, Description: r.Description, Codes: [], AutoCodes: [], _auto: new Map() });
        const b = buttons.get(k);
        if (r.ProcCode && !b.Codes.includes(r.ProcCode)) b.Codes.push(r.ProcCode);
        if (r.AutoCodeNum && Number(r.AutoCodeNum) > 0) {
          const a = Number(r.AutoCodeNum);
          if (!b._auto.has(a)) b._auto.set(a, { Description: r.AutoCode, Codes: [] });
          const ac = b._auto.get(a);
          if (r.AutoProcCode && !ac.Codes.includes(r.AutoProcCode)) ac.Codes.push(r.AutoProcCode);
        }
      }
      return [...buttons.values()].map(({ _auto, ...b }) => ({ ...b, AutoCodes: [..._auto.values()] }));
    },
  },

  tooth_numbering: {
    category: "chart",
    description: "The office's tooth-numbering system (Open Dental preference UseInternationalToothNumbers): universal, fdi, haderup or palmer. Only that one setting.",
    params: {},
    columns: ["System", "Value"],
    sql: () => `SELECT p.ValueString AS Value FROM preference p WHERE p.PrefName = 'UseInternationalToothNumbers'`,
    post: (rows) => {
      const v = rows.length ? String(rows[0].Value ?? "0").trim() : "0";
      const system = { 0: "universal", 1: "fdi", 2: "haderup", 3: "palmer" }[v] || "universal";
      return [{ System: system, Value: Number(v) || 0 }];
    },
  },

  operatories: {
    category: "schedule",
    description: "Operatories (chairs) with assigned providers.",
    params: {},
    sql: () => `SELECT OperatoryNum, OpName, Abbrev, ProvDentist, ProvHygienist, IsHygiene, ClinicNum, IsHidden
FROM operatory ORDER BY ItemOrder`,
  },
};

function reportDef(name) {
  const def = typeof name === "string" && Object.prototype.hasOwnProperty.call(REPORTS, name) ? REPORTS[name] : null;
  if (!def) throw new ODError(`Unknown report "${name}". Available: ${Object.keys(REPORTS).join(", ")}`, { code: "not_found" });
  return def;
}

/**
 * Validate a report's parameters. Returns { def, values, raw }: `values` are SQL-safe
 * fragments for def.sql(); `raw` are the same values as plain data (numbers, dates,
 * lists) for def.post() and the demo gateway's fake engine. partial: only check the
 * parameters given (for config defaults).
 */
function parseReportParams(name, input = {}, { partial = false } = {}) {
  const def = reportDef(name);
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new ODError("Report parameters must be an object.", { code: "bad_input" });
  }
  for (const k of Object.keys(input)) {
    if (!Object.prototype.hasOwnProperty.call(def.params, k)) throw new ODError(`Report "${name}" has no parameter "${k}".`, { code: "bad_input" });
  }
  const values = {};
  const raw = {};
  for (const [k, spec] of Object.entries(def.params)) {
    let v = input[k];
    if (v === undefined || v === null || v === "") v = spec.default;
    if (v === undefined) {
      if (spec.required && !partial) throw new ODError(`Report "${name}" needs "${k}" (${typeOf(spec).describe}).`, { code: "bad_input" });
      continue;
    }
    try {
      values[k] = typeOf(spec).parse(v);
    } catch (e) {
      throw new ODError(`Report "${name}" parameter "${k}" ${e.message}.`, { code: "bad_input" });
    }
    raw[k] = rawValue(typeOf(spec), values[k]);
  }
  if (values.from && values.to && values.from > values.to) {
    throw new ODError(`Report "${name}": "from" is after "to".`, { code: "bad_input" });
  }
  if (def.check && !partial) {
    try {
      def.check(raw);
    } catch (e) {
      throw new ODError(`Report "${name}" ${e.message}.`, { code: "bad_input" });
    }
  }
  return { def, values, raw };
}

/** The plain value behind a parsed SQL fragment. */
function rawValue(type, sql) {
  if (type === TYPES.date) return sql.slice(1, -1);
  if (type === TYPES.id || type === TYPES.int || type === TYPES.money) return Number(sql);
  if (type === TYPES.codes || type === TYPES.code_prefixes || type === TYPES.names) return sql.split(",").map((c) => c.slice(1, -1));
  if (type === TYPES.ids) return sql.split(",").map(Number);
  return sql;
}

/**
 * Report label (issue #42): every report's SQL carries a comment naming the report and
 * its checked parameters, e.g.
 *   SELECT /* tdc-report:daysheet v1 {"date":"2026-11-16"} *\/ a.AptNum, ...
 * Real Open Dental ignores comments; the shared demo Open Dental reads the label and
 * answers with invented rows in the real report's columns. The parameters are the
 * already-validated values (dates, numbers, codes), never anything else.
 */
const LABEL_VERSION = 1;
function labelSql(name, raw, sql) {
  const params = JSON.stringify(raw || {}).replace(/\*\//g, "*\\/");
  const label = `/* tdc-report:${name} v${LABEL_VERSION} ${params} */`;
  return /^\s*SELECT\b/i.test(sql) ? sql.replace(/^\s*SELECT\b/i, `SELECT ${label}`) : `${label} ${sql}`;
}

/** Read the label back: { name, version, params } or null. */
function parseLabel(sql) {
  const m = /\/\* tdc-report:([a-z0-9_]+) v(\d+) (\{.*?\}) \*\//.exec(String(sql || ""));
  if (!m) return null;
  try {
    return { name: m[1], version: Number(m[2]), params: JSON.parse(m[3].replace(/\*\\\//g, "*/")) };
  } catch {
    return null;
  }
}

/** Validate params and return the (labelled) SQL for a named report. */
function buildReport(name, input = {}) {
  const { def, values, raw } = parseReportParams(name, input);
  return labelSql(name, raw, def.sql(values));
}

/**
 * Run a named report on any client and return { rows, truncated }:
 *  - gateway client (TDC Office modules): POST /v1/reports/<name> on the gateway
 *  - demo client (fake data): the fake engine's rows, then the same post step
 *  - direct client: the SQL through Open Dental's ShortQuery, then the post step
 */
async function runReport(od, name, input = {}, { limit } = {}) {
  if (od && typeof od.runReport === "function") return od.runReport(name, input, { limit });
  const { def, values, raw } = parseReportParams(name, input);
  const result =
    od && typeof od.fakeReportRows === "function" ? await od.fakeReportRows(name, raw, { limit }) : await od.shortQuery(labelSql(name, raw, def.sql(values)), { limit });
  // A report that reached its own LIMIT is cut off too (issue #66): say so, so pages can
  // show "the first N" and never present part of a list as all of it.
  const hitLimit = def.params.limit && values.limit !== undefined && result.rows.length >= cap(values.limit);
  let rows = def.post ? def.post(result.rows, raw) : result.rows;
  // Only the columns the pages use leave the gateway (issue #6: minimal data).
  const cols = (def.columnsFor && def.columnsFor(raw)) || def.columns;
  if (cols) rows = rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] === undefined ? null : r[c]])));
  return { rows, truncated: !!result.truncated || !!hitLimit, ...(hitLimit ? { limit: cap(values.limit) } : {}) };
}

function typeOf(spec) {
  return typeof spec.type === "string" ? TYPES[spec.type] : spec.type;
}

/** Catalog description for listing (no SQL). */
function describeReports() {
  return Object.entries(REPORTS).map(([name, def]) => ({
    name,
    category: def.category,
    description: def.description,
    ...(def.columns ? { columns: def.columns } : {}),
    params: Object.fromEntries(
      Object.entries(def.params).map(([k, s]) => [
        k,
        { type: typeOf(s).describe, required: !!s.required, ...(s.default !== undefined ? { default: s.default } : {}) },
      ])
    ),
  }));
}

module.exports = {
  REPORTS,
  buildReport,
  labelSql,
  parseLabel,
  parseReportParams,
  runReport,
  describeReports,
  DEFAULT_HYGIENE_CODES,
  XRAY_CATEGORIES,
  FREQ_CATEGORIES,
  APT_STATUS,
  dateOnly,
  xrayRow,
  benefitYearStart,
  addMonths,
};
