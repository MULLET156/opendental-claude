"use strict";
/**
 * Fake report engine for the demo gateway. For each report it returns the rows
 * the real SQL would return from the fake office (same column names, before the
 * report's shared `post` step), so modules see the same shapes in the design
 * stage as they will from real Open Dental.
 *
 * A report without a fake here answers 501 with a clear message; add one when
 * a module needs it (and say so in the report request issue).
 */

const { ODError } = require("../core/odclient");
const { XRAY_CATEGORIES, FREQ_CATEGORIES } = require("../core/reports");
const { addDays, addMonths } = require("./fake-office");

const day = (dt) => String(dt || "").slice(0, 10);
const realDate = (d) => d && d > "1880-01-01";
const fee = (p) => Math.round(p.ProcFee * (p.UnitQty + p.BaseUnits) * 100) / 100;
const sum = (list) => Math.round(list.reduce((a, b) => a + b, 0) * 100) / 100;
const cmp = (...keys) => (a, b) => {
  for (const k of keys) {
    const x = a[k];
    const y = b[k];
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
};

const STATUS_NUM = { Scheduled: 1, Complete: 2, UnschedList: 3, ASAP: 4, Broken: 5, Planned: 6, PtNote: 7, PtNoteCompleted: 8 };
const aptStatus = (a) => (typeof a.AptStatus === "number" ? a.AptStatus : STATUS_NUM[a.AptStatus] || Number(a.AptStatus));

function index(o) {
  return {
    pat: new Map(o.patient.map((p) => [p.PatNum, p])),
    code: new Map(o.procedurecode.map((c) => [c.CodeNum, c])),
    prov: new Map(o.provider.map((p) => [p.ProvNum, p])),
    op: new Map(o.operatory.map((x) => [x.OperatoryNum, x])),
    def: new Map(o.definition.map((d) => [d.DefNum, d])),
    apt: new Map(o.appointment.map((a) => [a.AptNum, a])),
    plan: new Map(o.insplan.map((p) => [p.PlanNum, p])),
    sub: new Map(o.inssub.map((s) => [s.InsSubNum, s])),
    carrier: new Map(o.carrier.map((c) => [c.CarrierNum, c])),
    lab: new Map(o.laboratory.map((l) => [l.LaboratoryNum, l])),
  };
}

const scheduledFromToday = (ix, today, aptNum) => {
  const a = ix.apt.get(aptNum);
  return !!a && aptStatus(a) === 1 && day(a.AptDateTime) >= today;
};

function primaryPlan(o, ix, patNum) {
  const pp = o.patplan.find((x) => x.PatNum === patNum && x.Ordinal === 1);
  if (!pp) return null;
  const sub = ix.sub.get(pp.InsSubNum);
  const plan = sub && ix.plan.get(sub.PlanNum);
  if (!plan) return null;
  return { pp, sub, plan, carrier: ix.carrier.get(plan.CarrierNum) };
}

/** Whole years on a date, or null without a birthdate (only the age leaves; never the birthdate). */
function ageOn(birthdate, onDate) {
  if (!birthdate || birthdate < "1880-01-01") return null;
  const [by, bm, bd] = birthdate.split("-").map(Number);
  const [y, m, d] = onDate.split("-").map(Number);
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}

// New patients and their referral source, as core/reports.js (#82, #95).
const newPats = (o, p) => o.patient.filter((pt) => pt.DateFirstVisit && pt.DateFirstVisit >= p.from && pt.DateFirstVisit <= p.to && pt.PatStatus !== 4);
function npSource(o, pt) {
  const ra = (o.refattach || []).filter((x) => x.PatNum === pt.PatNum && x.RefType === 1).sort((a, b) => a.ItemOrder - b.ItemOrder || a.RefAttachNum - b.RefAttachNum)[0];
  const r = ra && (o.referral || []).find((x) => x.ReferralNum === ra.ReferralNum);
  if (!r) return "Unknown";
  if (r.PatNum > 0) return "Patient referral";
  if (r.IsDoctor) return `${r.FName} ${r.LName}`.trim();
  return !String(r.FName).trim() && String(r.LName).trim() ? r.LName.trim() : "Other person";
}

const FAKES = {
  dx_by_code(o, ix, p, today) {
    const months = Math.min(Math.max(Number(p.months) || 24, 1), 120);
    const min = Math.min(Math.max(Number(p.min) || 3, 1), 1000);
    const from = addMonths(today, -months);
    const m = new Map();
    for (const pl of o.procedurelog) {
      if (!(pl.Dx > 0) || !ix.def.get(pl.Dx)) continue;
      if (!((pl.ProcStatus === 2 && pl.ProcDate >= from) || (pl.ProcStatus === 1 && pl.DateTP >= from))) continue;
      const code = ix.code.get(pl.CodeNum).ProcCode;
      const k = `${code}|${pl.Dx}`;
      const r = m.get(k) || { ProcCode: code, DxDefNum: pl.Dx, DxName: ix.def.get(pl.Dx).ItemName, Count: 0 };
      r.Count++;
      m.set(k, r);
    }
    return [...m.values()].filter((r) => r.Count >= min).sort((a, b) => (a.ProcCode < b.ProcCode ? -1 : a.ProcCode > b.ProcCode ? 1 : b.Count - a.Count || a.DxDefNum - b.DxDefNum));
  },

  unscheduled_treatment(o, ix, p, today) {
    const hyg = new Set(p.include_hygiene === "true" ? [] : p.hygiene_codes || []);
    const codes = p.codes ? new Set(p.codes) : null;
    const prefixes = p.code_prefixes || null;
    const pats = p.patients ? new Set(p.patients) : null;
    return o.procedurelog
      .filter((pl) => {
        const pt = ix.pat.get(pl.PatNum);
        const c = ix.code.get(pl.CodeNum).ProcCode;
        return (
          pl.ProcStatus === 1 &&
          pt && pt.PatStatus === 0 &&
          !scheduledFromToday(ix, today, pl.AptNum) &&
          !hyg.has(c) &&
          (!p.provider || pl.ProvNum === p.provider) &&
          (!codes || codes.has(c)) &&
          (!prefixes || prefixes.some((x) => c.startsWith(x))) &&
          (p.min_fee === undefined || fee(pl) >= p.min_fee) &&
          (!pats || pats.has(pl.PatNum)) &&
          (!p.planned_from || (pl.DateTP && pl.DateTP >= p.planned_from))
        );
      })
      .map((pl) => {
        const pt = ix.pat.get(pl.PatNum);
        const c = ix.code.get(pl.CodeNum);
        const pr = ix.prov.get(pl.ProvNum);
        const d = ix.def.get(pl.Priority);
        return { PatNum: pl.PatNum, LName: pt.LName, FName: pt.FName, ProcNum: pl.ProcNum, ProcCode: c.ProcCode, Descript: c.Descript, ToothNum: pl.ToothNum, Surf: pl.Surf, Fee: fee(pl), ProvNum: pl.ProvNum, Provider: pr ? pr.Abbr : null, DateTP: pl.DateTP, Priority: d ? d.ItemName : "", AptNum: pl.AptNum, Dx: pl.Dx && ix.def.get(pl.Dx) ? ix.def.get(pl.Dx).ItemName : "", AsOf: today };
      })
      .sort(cmp("LName", "FName", "PatNum", "DateTP", "ProcNum"))
      .slice(0, p.limit);
  },

  // Issue #66: one row per patient, and totals, from the same procedures as unscheduled_treatment.
  plan_status(o, ix, p, today) {
    const all = FAKES.unscheduled_treatment(o, ix, { ...p, limit: 1e9 }, today);
    const last = new Map();
    for (const pl of o.procedurelog) if (pl.ProcStatus === 2 && pl.ProcDate < today && (!last.has(pl.PatNum) || pl.ProcDate > last.get(pl.PatNum))) last.set(pl.PatNum, pl.ProcDate);
    const m = new Map();
    for (const r of all) {
      const lv = last.get(r.PatNum) || null;
      const status = r.Priority === "Declined" ? "declined" : lv && r.DateTP < lv ? "schedule" : "discuss";
      const k = `${r.PatNum}|${status}`;
      const v = m.get(k) || { PatNum: r.PatNum, Status: status, Procedures: 0, Total: 0, codes: new Set(), OldestDateTP: r.DateTP, LastVisit: lv };
      v.Procedures++;
      v.Total = Math.round((v.Total + r.Fee) * 100) / 100;
      v.codes.add(r.ProcCode);
      if (r.DateTP < v.OldestDateTP) v.OldestDateTP = r.DateTP;
      m.set(k, v);
    }
    const order = { discuss: 0, schedule: 1, declined: 2 };
    return [...m.values()]
      .sort((a, b) => a.PatNum - b.PatNum || order[a.Status] - order[b.Status])
      .map(({ codes, ...v }) => ({ ...v, Codes: [...codes].sort().join(",") }));
  },

  daily_wins(o, ix, p) {
    const hyg = new Set(p.hygiene_codes || []);
    const code = (pl) => ix.code.get(pl.CodeNum).ProcCode;
    const r2 = (v) => Math.round(v * 100) / 100;
    const done = o.procedurelog.filter((pl) => pl.ProcStatus === 2 && pl.ProcDate === p.date);
    const made = new Set(o.appointment.filter((a) => a.SecDateTEntry && day(a.SecDateTEntry) === p.date && day(a.AptDateTime) > p.date && [1, 2].includes(aptStatus(a))).map((a) => a.AptNum));
    const sched = o.procedurelog.filter((pl) => made.has(pl.AptNum) && [1, 2].includes(pl.ProcStatus) && !hyg.has(code(pl)));
    const same = done.filter((pl) => pl.DateTP === p.date && !hyg.has(code(pl)));
    return [{
      Date: p.date,
      Production: r2(done.reduce((a, pl) => a + fee(pl), 0)),
      NewPatients: o.patient.filter((pt) => pt.DateFirstVisit === p.date && [0, 2].includes(pt.PatStatus)).length,
      ScheduledProcedures: sched.length,
      ScheduledAmount: r2(sched.reduce((a, pl) => a + fee(pl), 0)),
      SameDayProcedures: same.length,
      SameDayAmount: r2(same.reduce((a, pl) => a + fee(pl), 0)),
    }];
  },

  unscheduled_by_patient(o, ix, p, today) {
    const all = FAKES.unscheduled_treatment(o, ix, { ...p, limit: 1e9 }, today);
    const m = new Map();
    for (const r of all) {
      const v = m.get(r.PatNum) || { PatNum: r.PatNum, LName: r.LName, FName: r.FName, Procedures: 0, Total: 0, OldestDateTP: r.DateTP, codes: new Set(), AsOf: today };
      v.Procedures++;
      v.Total = sum([v.Total, r.Fee]);
      if (r.DateTP < v.OldestDateTP) v.OldestDateTP = r.DateTP;
      v.codes.add(r.ProcCode);
      m.set(r.PatNum, v);
    }
    return [...m.values()]
      .filter((v) => p.min_total === undefined || v.Total >= p.min_total)
      .map(({ codes, ...v }) => ({ ...v, Codes: [...codes].sort().join(",") }))
      .slice(0, p.limit);
  },

  unscheduled_totals(o, ix, p, today) {
    const rows = FAKES.unscheduled_by_patient(o, ix, { ...p, limit: 1e9 }, today);
    return [{ Patients: rows.length, Procedures: rows.reduce((a, r) => a + r.Procedures, 0), Total: sum(rows.map((r) => r.Total)), AsOf: today }];
  },

  finder_patients(o, ix, p, today) {
    const pats = p.patients ? new Set(p.patients) : null;
    return o.patient
      .filter((pt) => pt.PatStatus === 0 && (!pats || pats.has(pt.PatNum)) && (!p.provider || pt.PriProv === p.provider))
      .map((pt) => {
        const done = o.appointment.filter((a) => a.PatNum === pt.PatNum && aptStatus(a) === 2).map((a) => day(a.AptDateTime)).sort();
        const nextA = o.appointment.filter((a) => a.PatNum === pt.PatNum && aptStatus(a) === 1 && day(a.AptDateTime) >= today).sort((a, b) => (a.AptDateTime < b.AptDateTime ? -1 : a.AptDateTime > b.AptDateTime ? 1 : a.AptNum - b.AptNum))[0];
        const pr = ix.prov.get(pt.PriProv);
        return { PatNum: pt.PatNum, LName: pt.LName, FName: pt.FName, Age: ageOn(pt.Birthdate, today), PriProv: pt.PriProv, Provider: pr ? pr.Abbr : null, LastVisit: done.length ? done[done.length - 1] : null, NextVisit: nextA ? day(nextA.AptDateTime) : null, NextVisitBooked: nextA && nextA.SecDateTEntry ? day(nextA.SecDateTEntry) : null, AsOf: today };
      })
      .filter((r) => (p.min_age === undefined || (r.Age !== null && r.Age >= p.min_age)) && (p.max_age === undefined || (r.Age !== null && r.Age <= p.max_age)))
      .filter((r) => (!p.last_visit_after || (r.LastVisit && r.LastVisit >= p.last_visit_after)) && (!p.last_visit_before || (r.LastVisit && r.LastVisit < p.last_visit_before)))
      .sort(cmp("LName", "FName", "PatNum"))
      .slice(0, p.limit);
  },

  hygiene_lapsed(o, ix, p, today) {
    const codes = new Set(p.codes || ["D1110", "D1120", "D4346", "D4910"]);
    const n = Math.min(Math.max(Number(p.min_visits) || 3, 1), 50);
    const y = Math.min(Math.max(Number(p.years) || 3, 1), 10);
    const l = Math.min(Math.max(Number(p.lapsed_months) || 9, 1), 60);
    const shift = (d, months) => {
      const x = new Date(`${d}T12:00:00Z`);
      x.setUTCMonth(x.getUTCMonth() - months);
      return x.toISOString().slice(0, 10);
    };
    const cutoff = shift(today, l), from = shift(cutoff, 12 * y);
    const by = new Map();
    for (const pl of o.procedurelog) {
      if (pl.ProcStatus !== 2 || !codes.has(ix.code.get(pl.CodeNum).ProcCode)) continue;
      const v = by.get(pl.PatNum) || { days: new Set(), last: "" };
      if (pl.ProcDate >= from) v.days.add(pl.ProcDate);
      if (pl.ProcDate > v.last) v.last = pl.ProcDate;
      by.set(pl.PatNum, v);
    }
    return [...by]
      .filter(([pat, v]) => v.last < cutoff && v.days.size >= n && (ix.pat.get(pat) || {}).PatStatus === 0)
      .filter(([pat]) => !o.appointment.some((a) => a.PatNum === pat && aptStatus(a) === 1 && day(a.AptDateTime) >= today))
      .map(([pat, v]) => ({ PatNum: pat, LName: ix.pat.get(pat).LName, FName: ix.pat.get(pat).FName, HygieneVisits: v.days.size, LastHygiene: v.last, AsOf: today }))
      .sort(cmp("LName", "FName", "PatNum"))
      .slice(0, p.limit);
  },

  booked_by_patient(o, ix, p, today) {
    const pats = new Set(p.patients);
    const hyg = new Set(p.include_hygiene === "true" ? [] : p.hygiene_codes || []);
    const m = new Map();
    for (const pl of o.procedurelog) {
      if (pl.ProcStatus !== 1 || !pats.has(pl.PatNum) || !scheduledFromToday(ix, today, pl.AptNum)) continue;
      if ((ix.pat.get(pl.PatNum) || {}).PatStatus !== 0 || hyg.has(ix.code.get(pl.CodeNum).ProcCode)) continue;
      const v = m.get(pl.PatNum) || { PatNum: pl.PatNum, Procedures: 0, Total: 0, AsOf: today };
      v.Procedures++;
      v.Total = sum([v.Total, fee(pl)]);
      m.set(pl.PatNum, v);
    }
    return [...m.values()].sort((a, b) => a.PatNum - b.PatNum);
  },

  finder_counts(o, ix, p, today) {
    const hyg = ["D0120", "D0140", "D0150", "D0210", "D0272", "D0274", "D1110", "D1120", "D1206", "D1208", "D4341", "D4342", "D4346", "D4355", "D4910"];
    const noFuture = FAKES.no_future_appointment(o, ix, { hygiene_codes: hyg, include_never_seen: "false", limit: 1e9 }, today).length;
    const recall = new Set(FAKES.recall_overdue(o, ix, { limit: 1e9 }, today).map((r) => r.PatNum)).size;
    const left = FAKES.insurance_remaining(o, ix, { limit: 1e9 }, today).filter((r) => r.AnnualMax !== null && r.AnnualMax !== undefined && Number(r.AnnualMax) - Number(r.Used || 0) > 0).length;
    return [{ NoFuture: noFuture, RecallOverdue: recall, BenefitsLeft: left, AsOf: today }];
  },

  no_future_appointment(o, ix, p, today) {
    return o.patient
      .filter((pt) => pt.PatStatus === 0 && (!p.provider || pt.PriProv === p.provider))
      .filter((pt) => !o.appointment.some((a) => a.PatNum === pt.PatNum && aptStatus(a) === 1 && day(a.AptDateTime) >= today))
      .map((pt) => {
        const visits = o.appointment.filter((a) => a.PatNum === pt.PatNum && aptStatus(a) === 2).map((a) => day(a.AptDateTime)).sort();
        const pr = ix.prov.get(pt.PriProv);
        return {
          PatNum: pt.PatNum,
          LName: pt.LName,
          FName: pt.FName,
          PriProv: pt.PriProv,
          Provider: pr ? pr.Abbr : null,
          LastVisit: visits.length ? visits[visits.length - 1] : null,
          PlannedTotal: sum(o.procedurelog.filter((pl) => pl.PatNum === pt.PatNum && pl.ProcStatus === 1 && !(p.hygiene_codes || []).includes(ix.code.get(pl.CodeNum).ProcCode)).map(fee)),
          AsOf: today,
        };
      })
      .filter((r) => (p.include_never_seen === "true" || r.LastVisit !== null) && (!p.last_visit_after || (r.LastVisit && r.LastVisit >= p.last_visit_after)) && (!p.last_visit_before || (r.LastVisit && r.LastVisit < p.last_visit_before)))
      .sort((a, b) => String(b.LastVisit).localeCompare(String(a.LastVisit)) || a.PatNum - b.PatNum)
      .slice(0, p.limit);
  },

  xray_history(o, ix, p, today) {
    return history(o, ix, p, today, XRAY_CATEGORIES);
  },

  // #157: same as xray_history, more categories; SRP dates carry their quadrant (Surf).
  frequency_history(o, ix, p, today) {
    const want = (p.categories || Object.keys(FREQ_CATEGORIES)).map((c) => String(c).toUpperCase());
    return history(o, ix, p, today, Object.fromEntries(want.map((c) => [c, FREQ_CATEGORIES[c]])));
  },

  // #153: implants placed (D6010/D6013 completed), no restoration done on that tooth since.
  implants_to_restore(o, ix, p, today) {
    const body = new Set(p.body_codes || ["D6010", "D6013"]);
    const rest = new Set(p.restoration_codes || ["D6056", "D6057", "D6058", "D6059", "D6060", "D6061", "D6062", "D6063", "D6064", "D6065", "D6066", "D6067", "D6082", "D6083", "D6084", "D6085", "D6086", "D6087", "D6088", "D6094", "D6097", "D6194"]);
    const arch = new Set(p.arch_codes || ["D6110", "D6111", "D6112", "D6113", "D6114", "D6115", "D6116", "D6117", "D6118", "D6119"]);
    const from = p.placed_from || addMonths(today, -36);
    const to = p.placed_to || addMonths(today, -3);
    const pats = p.patients ? new Set(p.patients) : null;
    const code = (pl) => ix.code.get(pl.CodeNum).ProcCode;
    return o.procedurelog
      .filter((pl) => pl.ProcStatus === 2 && body.has(code(pl)) && pl.ProcDate >= from && pl.ProcDate <= to && ix.pat.get(pl.PatNum) && ix.pat.get(pl.PatNum).PatStatus === 0 && (!pats || pats.has(pl.PatNum)))
      .filter((pl) => !o.procedurelog.some((r) => r.PatNum === pl.PatNum && [2, 3, 4].includes(r.ProcStatus) && r.ProcDate >= pl.ProcDate && ((rest.has(code(r)) && r.ToothNum === pl.ToothNum) || arch.has(code(r)))))
      .map((pl) => {
        const planned = o.procedurelog.filter((t) => t.PatNum === pl.PatNum && t.ProcStatus === 1 && t.ToothNum === pl.ToothNum && rest.has(code(t)));
        const pt = ix.pat.get(pl.PatNum);
        return { PatNum: pl.PatNum, LName: pt.LName, FName: pt.FName, ProcNum: pl.ProcNum, ToothNum: pl.ToothNum, PlacedDate: pl.ProcDate, PlannedCount: planned.length, PlannedFee: sum(planned.map(fee)), AsOf: today };
      })
      .sort((a, b) => (a.PlacedDate < b.PlacedDate ? -1 : a.PlacedDate > b.PlacedDate ? 1 : 0) || cmp("LName", "FName", "PatNum")(a, b))
      .slice(0, p.limit || 5000);
  },

  insurance_coverage(o, ix, p, today) {
    const [y, m] = today.split("-").map(Number);
    const pick = (rows) => rows.sort((a, b) => b.PatPlanNum - a.PatPlanNum || a.BenefitNum - b.BenefitNum)[0];
    return o.patplan
      .filter((pp) => pp.PatNum === p.patient)
      .sort((a, b) => a.Ordinal - b.Ordinal || a.PatPlanNum - b.PatPlanNum)
      .map((pp) => {
        const sub = ix.sub.get(pp.InsSubNum);
        const plan = ix.plan.get(sub.PlanNum);
        const ca = ix.carrier.get(plan.CarrierNum);
        const subscriber = ix.pat.get(sub.Subscriber);
        const mr = plan.MonthRenew <= 1 ? 1 : plan.MonthRenew;
        const start = `${m >= mr ? y : y - 1}-${String(mr).padStart(2, "0")}-01`;
        const end = addMonths(start, 12);
        const mine = (b) => b.PlanNum === plan.PlanNum || b.PatPlanNum === pp.PatPlanNum;
        const maxRow = pick(o.benefit.filter((b) => mine(b) && b.BenefitType === 5 && b.CovCatNum === 0 && b.CodeNum === 0 && b.MonetaryAmt > 0 && b.QuantityQualifier === 0 && [1, 2].includes(b.TimePeriod) && b.CoverageLevel !== 2));
        const dedRow = pick(o.benefit.filter((b) => mine(b) && b.BenefitType === 2 && b.CovCatNum === 0 && b.CodeNum === 0 && b.MonetaryAmt >= 0 && b.CoverageLevel === 1 && [1, 2].includes(b.TimePeriod)));
        const cps = o.claimproc.filter((cp) => cp.PatNum === pp.PatNum && cp.InsSubNum === pp.InsSubNum && [0, 1, 3, 4, 9].includes(cp.Status) && cp.ProcDate >= start && cp.ProcDate < end);
        const subsOnPlan = new Set(o.inssub.filter((s) => s.PlanNum === plan.PlanNum).map((s) => s.InsSubNum));
        return {
          PatNum: pp.PatNum,
          PatPlanNum: pp.PatPlanNum,
          Ordinal: pp.Ordinal,
          Relationship: pp.Relationship,
          PatID: pp.PatID || "",
          InsSubNum: sub.InsSubNum,
          Subscriber: sub.Subscriber,
          SubscriberName: subscriber ? `${subscriber.LName}, ${subscriber.FName}` : null,
          SubscriberID: sub.SubscriberID,
          DateEffective: sub.DateEffective,
          DateTerm: sub.DateTerm || MIN_DATE,
          PlanNum: plan.PlanNum,
          GroupName: plan.GroupName,
          GroupNum: plan.GroupNum,
          MonthRenew: plan.MonthRenew,
          PlanType: plan.PlanType || "",
          PlanNote: String(plan.PlanNote || "").slice(0, 500),
          CarrierNum: ca.CarrierNum,
          CarrierName: ca.CarrierName,
          ElectID: ca.ElectID || "",
          Phone: ca.Phone || "",
          Address: ca.Address || "",
          City: ca.City || "",
          State: ca.State || "",
          Zip: ca.Zip || "",
          PatientsOnPlan: new Set(o.patplan.filter((x) => subsOnPlan.has(x.InsSubNum)).map((x) => x.PatNum)).size,
          BenefitYearStart: start,
          AnnualMax: maxRow ? maxRow.MonetaryAmt : null,
          DeductibleInd: dedRow ? dedRow.MonetaryAmt : null,
          AsOf: today,
          Used: sum(cps.map((cp) => (cp.Status === 0 ? cp.InsPayEst : cp.InsPayAmt))),
          DeductibleMet: sum(cps.map((cp) => cp.DedApplied || 0)),
        };
      });
  },

  insurance_benefits(o, ix, p) {
    const plans = new Set(p.plans || []);
    const pps = new Set(p.patplans || []);
    const cat = new Map((o.covcat || []).map((c) => [c.CovCatNum, c]));
    const grp = new Map((o.codegroup || []).map((g) => [g.CodeGroupNum, g]));
    return o.benefit
      .filter((b) => plans.has(b.PlanNum) || pps.has(b.PatPlanNum))
      .sort((a, b) => a.PlanNum - b.PlanNum || a.PatPlanNum - b.PatPlanNum || a.BenefitNum - b.BenefitNum)
      .slice(0, p.limit)
      .map((b) => ({
        BenefitNum: b.BenefitNum,
        PlanNum: b.PlanNum,
        PatPlanNum: b.PatPlanNum,
        CovCatNum: b.CovCatNum,
        CovCatName: cat.has(b.CovCatNum) ? cat.get(b.CovCatNum).Description : null,
        EbenefitCat: cat.has(b.CovCatNum) ? cat.get(b.CovCatNum).EbenefitCat : null,
        BenefitType: b.BenefitType,
        Percent: b.Percent,
        MonetaryAmt: b.MonetaryAmt,
        TimePeriod: b.TimePeriod,
        QuantityQualifier: b.QuantityQualifier,
        Quantity: b.Quantity,
        CodeNum: b.CodeNum,
        ProcCode: b.CodeNum ? ix.code.get(b.CodeNum).ProcCode : null,
        CodeGroupNum: b.CodeGroupNum || 0,
        CodeGroupName: grp.has(b.CodeGroupNum) ? grp.get(b.CodeGroupNum).GroupName : null,
        CoverageLevel: b.CoverageLevel,
      }));
  },

  insurance_verified(o, ix, p) {
    const who = new Set(p.patients || []);
    const onDay = p.date ? new Set(o.appointment.filter((a) => day(a.AptDateTime) === p.date && [1, 2].includes(aptStatus(a))).map((a) => a.PatNum)) : null;
    return o.patient
      .filter((pt) => (!p.patients || who.has(pt.PatNum)) && (!onDay || onDay.has(pt.PatNum)))
      .sort((a, b) => a.PatNum - b.PatNum)
      .map((pt) => {
        const d = (o.commlog || []).filter((c) => c.PatNum === pt.PatNum && /^Benefits verified/.test(c.Note || "")).map((c) => day(c.CommDateTime));
        for (const pp of o.patplan.filter((x) => x.PatNum === pt.PatNum)) {
          const sub = ix.sub.get(pp.InsSubNum);
          for (const v of o.insverify || []) {
            if ((v.VerifyType === 2 && v.FKey === pp.PatPlanNum) || (v.VerifyType === 1 && sub && v.FKey === sub.PlanNum)) d.push(v.DateLastVerified);
          }
        }
        const real = d.filter((x) => x && x > "1880-01-01").sort();
        return { PatNum: pt.PatNum, LastVerified: real.length ? real[real.length - 1] : null };
      });
  },

  insurance_verify_dates(o, ix, p) {
    const want = new Set(p.patplans);
    const newest = (type, key) => {
      const d = (o.insverify || []).filter((v) => v.VerifyType === type && v.FKey === key && v.DateLastVerified > "1880-01-01").map((v) => v.DateLastVerified).sort();
      return d.length ? d[d.length - 1] : null;
    };
    return o.patplan
      .filter((pp) => want.has(pp.PatPlanNum))
      .sort((a, b) => a.PatPlanNum - b.PatPlanNum)
      .map((pp) => {
        const sub = ix.sub.get(pp.InsSubNum);
        return { PatPlanNum: pp.PatPlanNum, PatNum: pp.PatNum, PlanNum: sub.PlanNum, EnrollmentVerified: newest(2, pp.PatPlanNum), BenefitsVerified: newest(1, sub.PlanNum) };
      });
  },

  insurance_plan_usage(o, ix, p) {
    return o.insplan
      .filter((ip) => p.plans.includes(ip.PlanNum))
      .sort((a, b) => a.PlanNum - b.PlanNum)
      .map((ip) => {
        const subs = new Set(o.inssub.filter((s) => s.PlanNum === ip.PlanNum).map((s) => s.InsSubNum));
        return { PlanNum: ip.PlanNum, Subscribers: subs.size, PatientsOnPlan: new Set(o.patplan.filter((pp) => subs.has(pp.InsSubNum)).map((pp) => pp.PatNum)).size };
      });
  },

  insurance_remaining(o, ix, p, today) {
    const pats = p.patients ? new Set(p.patients) : null;
    const [y, m] = today.split("-").map(Number);
    return o.patplan
      .filter((pp) => pp.Ordinal === 1 && (!pats || pats.has(pp.PatNum)))
      .map((pp) => {
        const pt = ix.pat.get(pp.PatNum);
        const sub = ix.sub.get(pp.InsSubNum);
        const plan = ix.plan.get(sub.PlanNum);
        return { pt, pp, sub, plan, carrier: ix.carrier.get(plan.CarrierNum) };
      })
      .filter((x) => x.pt.PatStatus === 0 && (!p.carrier || x.plan.CarrierNum === p.carrier))
      .map(({ pt, pp, plan, carrier }) => {
        const mr = plan.MonthRenew <= 1 ? 1 : plan.MonthRenew;
        const start = `${m >= mr ? y : y - 1}-${String(mr).padStart(2, "0")}-01`;
        const end = addMonths(start, 12);
        const maxRow = o.benefit
          .filter((b) => b.BenefitType === 5 && b.CovCatNum === 0 && b.CodeNum === 0 && b.MonetaryAmt > 0 && b.QuantityQualifier === 0 && [1, 2].includes(b.TimePeriod) && b.CoverageLevel !== 2 && (b.PlanNum === plan.PlanNum || b.PatPlanNum === pp.PatPlanNum))
          .sort((a, b) => b.PatPlanNum - a.PatPlanNum || a.BenefitNum - b.BenefitNum)[0];
        const used = sum(
          o.claimproc
            .filter((cp) => cp.PatNum === pt.PatNum && cp.InsSubNum === pp.InsSubNum && [0, 1, 3, 4, 9].includes(cp.Status) && cp.ProcDate >= start && cp.ProcDate < end)
            .map((cp) => (cp.Status === 0 ? cp.InsPayEst : cp.InsPayAmt))
        );
        const ver = (o.insverify || [])
          .filter((v) => v.DateLastVerified > "1880-01-01" && ((v.VerifyType === 1 && v.FKey === plan.PlanNum) || (v.VerifyType === 2 && v.FKey === pp.PatPlanNum)))
          .map((v) => v.DateLastVerified)
          .sort();
        const changed = [pp.SecDateTEntry, pp.SecDateTEdit, ix.sub.get(pp.InsSubNum).DateEffective, ix.sub.get(pp.InsSubNum).SecDateTEdit, plan.SecDateTEdit].filter((d) => d && d > "0001-01-01").sort();
        return { PatNum: pt.PatNum, LName: pt.LName, FName: pt.FName, Carrier: carrier.CarrierName, GroupName: plan.GroupName, BenefitYearStart: start, AnnualMax: maxRow ? maxRow.MonetaryAmt : null, Used: used, LastVerified: ver.length ? ver[ver.length - 1] : null, CoverageChanged: changed.length ? changed[changed.length - 1] : null, AsOf: today };
      })
      .sort(cmp("LName", "FName", "PatNum"))
      .slice(0, p.limit);
  },

  daysheet(o, ix, p) {
    const statuses = p.include_broken === "true" ? [1, 2, 5] : [1, 2];
    return o.appointment
      .filter((a) => day(a.AptDateTime) === p.date && statuses.includes(aptStatus(a)))
      .filter((a) => (!p.provider || a.ProvNum === p.provider || a.ProvHyg === p.provider) && (!p.op || a.Op === p.op))
      .map((a) => {
        const pt = ix.pat.get(a.PatNum);
        const procs = o.procedurelog.filter((pl) => pl.AptNum === a.AptNum && [1, 2].includes(pl.ProcStatus)).sort((x, y) => x.ProcNum - y.ProcNum);
        const op = ix.op.get(a.Op);
        const pr = ix.prov.get(a.ProvNum);
        const ph = ix.prov.get(a.ProvHyg);
        const conf = ix.def.get(a.Confirmed);
        return {
          AptNum: a.AptNum,
          AptDateTime: a.AptDateTime,
          Minutes: String(a.Pattern || "").length * 5,
          AptStatus: aptStatus(a),
          PatNum: a.PatNum,
          LName: pt.LName,
          FName: pt.FName,
          Preferred: pt.Preferred,
          Age: ageOn(pt.Birthdate, day(a.AptDateTime)),
          ProvNum: a.ProvNum,
          Provider: pr ? pr.Abbr : null,
          ProvHyg: a.ProvHyg || 0,
          Hygienist: ph ? ph.Abbr : null,
          OpNum: a.Op,
          OpName: op ? op.OpName : null,
          OpOrder: op ? op.ItemOrder : null,
          ProcDescript: a.ProcDescript || "",
          IsHygiene: a.IsHygiene,
          IsNewPatient: a.IsNewPatient,
          Confirmed: conf ? conf.ItemName : "",
          Procedures: procs.map((pl) => ix.code.get(pl.CodeNum).ProcCode + (pl.ToothNum ? ` #${pl.ToothNum}` : "") + (pl.Surf ? ` ${pl.Surf}` : "")).join(", ") || null,
          ScheduledFee: sum(procs.map(fee)),
          _order: op ? op.ItemOrder : 99,
        };
      })
      .sort(cmp("AptDateTime", "_order", "AptNum"))
      .map(({ _order, ...r }) => r);
  },

  daysheet_goals(o, ix, p) {
    const secs = new Map();
    for (const s of o.schedule || []) {
      if (s.SchedDate !== p.date || s.SchedType !== 1 || !s.ProvNum) continue;
      const t = (x) => x.split(":").reduce((a, v) => a * 60 + Number(v), 0);
      if (t(s.StopTime) > t(s.StartTime)) secs.set(s.ProvNum, (secs.get(s.ProvNum) || 0) + t(s.StopTime) - t(s.StartTime));
    }
    const prod = new Map();
    for (const a of o.appointment) {
      if (day(a.AptDateTime) !== p.date || ![1, 2].includes(aptStatus(a))) continue;
      for (const pl of o.procedurelog) if (pl.AptNum === a.AptNum && [1, 2].includes(pl.ProcStatus)) prod.set(pl.ProvNum, (prod.get(pl.ProvNum) || 0) + fee(pl));
    }
    return o.provider
      .filter((pv) => secs.has(pv.ProvNum) || prod.has(pv.ProvNum))
      .sort((a, b) => a.IsSecondary - b.IsSecondary || (a.ItemOrder || 0) - (b.ItemOrder || 0) || a.ProvNum - b.ProvNum)
      .map((pv) => ({ ProvNum: pv.ProvNum, Provider: pv.Abbr, IsHygienist: pv.IsSecondary, HourlyGoal: pv.HourlyProdGoalAmt || 0, Secs: secs.get(pv.ProvNum) || 0, ScheduledProduction: Math.round((prod.get(pv.ProvNum) || 0) * 100) / 100 }));
  },

  goals_by_day(o, ix, p) {
    const out = [];
    for (let d = p.from; d <= p.to; d = addDays(d, 1)) for (const r of FAKES.daysheet_goals(o, ix, { date: d })) out.push({ Date: d, ...r });
    return out;
  },

  staff_hours_by_employee(o, ix, p) {
    const secs = (t) => {
      const neg = String(t).startsWith("-");
      const v = String(t).replace("-", "").split(":").reduce((a, x) => a * 60 + Number(x), 0);
      return neg ? -v : v;
    };
    const by = new Map();
    const add = (d, emp, s) => {
      if (d < p.from || d > p.to) return;
      by.set(emp, (by.get(emp) || 0) + s);
    };
    for (const e of o.clockevent || []) {
      if (![0, 1].includes(e.ClockStatus) || !(e.TimeDisplayed2 > e.TimeDisplayed1)) continue;
      const span = (Date.parse(e.TimeDisplayed2.replace(" ", "T") + "Z") - Date.parse(e.TimeDisplayed1.replace(" ", "T") + "Z")) / 1000;
      add(day(e.TimeDisplayed1), e.EmployeeNum, span + secs(e.AdjustIsOverridden ? e.Adjust : e.AdjustAuto));
    }
    for (const t of o.timeadjust || []) add(day(t.TimeEntry), t.EmployeeNum, secs(t.RegHours) + secs(t.OTimeHours));
    return [...by.entries()]
      .map(([emp, s]) => {
        const e = (o.employee || []).find((x) => x.EmployeeNum === emp) || {};
        return { EmployeeNum: emp, FName: e.FName, IsHidden: e.IsHidden || 0, Hours: Math.round((s / 3600) * 100) / 100 };
      })
      .sort((a, b) => b.Hours - a.Hours || a.EmployeeNum - b.EmployeeNum);
  },

  case_acceptance(o, ix, p, today) {
    const hyg = new Set(p.hygiene_codes || []);
    const provs = p.providers ? new Set(p.providers) : null;
    const scheduled = new Set(o.appointment.filter((a) => aptStatus(a) === 1).map((a) => a.AptNum));
    const last = new Map();
    for (const pl of o.procedurelog) if (pl.ProcStatus === 2 && pl.ProcDate < today && (!last.has(pl.PatNum) || pl.ProcDate > last.get(pl.PatNum))) last.set(pl.PatNum, pl.ProcDate);
    const r2 = (v) => Math.round(v * 100) / 100;
    const inRange = (pl) => [1, 2].includes(pl.ProcStatus) && pl.DateTP && pl.DateTP >= p.from && pl.DateTP <= p.to && !hyg.has(ix.code.get(pl.CodeNum).ProcCode);
    let big = null;
    if (p.min_amount != null) {
      const tot = new Map();
      for (const pl of o.procedurelog) if (inRange(pl)) tot.set(pl.PatNum, (tot.get(pl.PatNum) || 0) + fee(pl));
      big = new Set([...tot].filter(([, v]) => v >= Number(p.min_amount)).map(([k]) => k));
    }
    const byMonth = p.by === "month";
    const by = new Map();
    for (const pl of o.procedurelog) {
      if (!inRange(pl) || (big && !big.has(pl.PatNum))) continue;
      if ((ix.pat.get(pl.PatNum) || {}).PatStatus === 4) continue;
      if (provs && !provs.has(pl.ProvNum)) continue;
      const key = byMonth ? pl.DateTP.slice(0, 7) : pl.ProvNum;
      const r = by.get(key) || { ...(byMonth ? { Month: key } : { ProvNum: pl.ProvNum, Provider: (ix.prov.get(pl.ProvNum) || {}).Abbr }), Planned: 0, PlannedAmount: 0, Completed: 0, CompletedAmount: 0, SameDay: 0, SameDayAmount: 0, Scheduled: 0, ScheduledAmount: 0, Unscheduled: 0, UnscheduledAmount: 0, UnscheduledSchedule: 0, UnscheduledDiscuss: 0 };
      const f = fee(pl);
      r.Planned++;
      r.PlannedAmount = r2(r.PlannedAmount + f);
      if (pl.ProcStatus === 2) {
        r.Completed++;
        r.CompletedAmount = r2(r.CompletedAmount + f);
        if (pl.ProcDate === pl.DateTP) (r.SameDay++, (r.SameDayAmount = r2(r.SameDayAmount + f)));
      } else if (pl.AptNum && scheduled.has(pl.AptNum)) {
        r.Scheduled++;
        r.ScheduledAmount = r2(r.ScheduledAmount + f);
      } else {
        r.Unscheduled++;
        r.UnscheduledAmount = r2(r.UnscheduledAmount + f);
        const lv = last.get(pl.PatNum);
        if (lv && pl.DateTP < lv) r.UnscheduledSchedule++;
        else r.UnscheduledDiscuss++;
      }
      by.set(key, r);
    }
    return [...by.values()].sort(byMonth ? cmp("Month") : (a, b) => b.PlannedAmount - a.PlannedAmount);
  },

  new_patients_by_source(o, ix, p) {
    const r2 = (v) => Math.round(v * 100) / 100;
    const by = new Map();
    for (const pt of o.patient) {
      if (!pt.DateFirstVisit || pt.DateFirstVisit < p.from || pt.DateFirstVisit > p.to || pt.PatStatus === 4) continue;
      const ra = (o.refattach || []).filter((x) => x.PatNum === pt.PatNum && x.RefType === 1).sort((a, b) => a.ItemOrder - b.ItemOrder || a.RefAttachNum - b.RefAttachNum)[0];
      const r = ra && (o.referral || []).find((x) => x.ReferralNum === ra.ReferralNum);
      const source = !r ? "Unknown" : r.PatNum > 0 ? "Patient referral" : r.IsDoctor ? `${r.FName} ${r.LName}`.trim() : !String(r.FName).trim() && String(r.LName).trim() ? r.LName.trim() : "Other person";
      const prod = o.procedurelog.filter((pl) => pl.PatNum === pt.PatNum && pl.ProcStatus === 2 && pl.ProcDate >= pt.DateFirstVisit).reduce((a, pl) => a + fee(pl), 0);
      const v = by.get(source) || { Source: source, Patients: 0, Production: 0 };
      v.Patients++;
      v.Production = r2(v.Production + prod);
      by.set(source, v);
    }
    return [...by.values()].sort((a, b) => b.Patients - a.Patients || a.Source.localeCompare(b.Source));
  },

  // ---- Patients tab (#95) ----
  new_patients_by_month(o, ix, p) {
    const by = new Map();
    for (const pt of newPats(o, p)) {
      const k = `${pt.DateFirstVisit.slice(0, 7)}|${npSource(o, pt)}`;
      by.set(k, (by.get(k) || 0) + 1);
    }
    return [...by.entries()]
      .map(([k, n]) => ({ Month: k.split("|")[0], Source: k.split("|")[1], Patients: n }))
      .sort((a, b) => a.Month.localeCompare(b.Month) || b.Patients - a.Patients || a.Source.localeCompare(b.Source));
  },

  new_patient_retention(o, ix, p, today) {
    const m = Math.min(Math.max(Number(p.months) || 6, 1), 36);
    const hygCodes = new Set(["D1110", "D1120", "D4346", "D4910"]);
    const t = { NewPatients: 0, ReturnedHygiene: 0, ReturnedAny: 0, BookedNow: 0, NotEligibleYet: 0, Eligible: 0, ReturnedHygieneEligible: 0, ReturnedAnyEligible: 0, Months: m };
    for (const pt of newPats(o, p)) {
      const fv = pt.DateFirstVisit;
      const end = addMonths(fv, m);
      const elig = end <= today;
      const hyg = o.procedurelog.some((pl) => pl.PatNum === pt.PatNum && pl.ProcStatus === 2 && hygCodes.has(ix.code.get(pl.CodeNum).ProcCode) && pl.ProcDate > fv && pl.ProcDate <= end);
      const any = o.appointment.some((a) => a.PatNum === pt.PatNum && aptStatus(a) === 2 && day(a.AptDateTime) > fv && day(a.AptDateTime) <= end);
      const booked = o.appointment.some((a) => a.PatNum === pt.PatNum && aptStatus(a) === 1 && day(a.AptDateTime) >= today);
      t.NewPatients++;
      if (hyg) t.ReturnedHygiene++;
      if (any) t.ReturnedAny++;
      if (booked) t.BookedNow++;
      if (elig) (t.Eligible++, hyg && t.ReturnedHygieneEligible++, any && t.ReturnedAnyEligible++);
      else t.NotEligibleYet++;
    }
    return [t];
  },

  new_patients_by_provider(o, ix, p) {
    const r2 = (v) => Math.round(v * 100) / 100;
    const by = new Map();
    for (const pt of newPats(o, p)) {
      const fv = pt.DateFirstVisit;
      const first = o.procedurelog.filter((pl) => pl.PatNum === pt.PatNum && pl.ProcStatus === 2 && pl.ProcDate === fv);
      const per = new Map();
      for (const pl of first) per.set(pl.ProvNum, (per.get(pl.ProvNum) || 0) + fee(pl));
      const prov = [...per.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
      const provNum = prov ? prov[0] : 0;
      const pr = ix.prov.get(provNum);
      const v = by.get(provNum) || { ProvNum: provNum, Provider: pr ? pr.Abbr : "None", IsHygienist: pr && pr.IsSecondary ? 1 : 0, Patients: 0, FirstVisitProduction: 0, Production: 0 };
      v.Patients++;
      v.FirstVisitProduction = r2(v.FirstVisitProduction + first.reduce((a, pl) => a + fee(pl), 0));
      v.Production = r2(v.Production + o.procedurelog.filter((pl) => pl.PatNum === pt.PatNum && pl.ProcStatus === 2 && pl.ProcDate >= fv).reduce((a, pl) => a + fee(pl), 0));
      by.set(provNum, v);
    }
    return [...by.values()].sort((a, b) => b.Patients - a.Patients || a.ProvNum - b.ProvNum);
  },

  new_patient_acceptance(o, ix, p, today) {
    const hyg = new Set(p.hygiene_codes || []);
    const scheduled = new Set(o.appointment.filter((a) => aptStatus(a) === 1).map((a) => a.AptNum));
    const last = new Map();
    for (const pl of o.procedurelog) if (pl.ProcStatus === 2 && pl.ProcDate < today && (!last.has(pl.PatNum) || pl.ProcDate > last.get(pl.PatNum))) last.set(pl.PatNum, pl.ProcDate);
    const r2 = (v) => Math.round(v * 100) / 100;
    const t = { Patients: 0, Planned: 0, PlannedAmount: 0, Completed: 0, CompletedAmount: 0, SameDay: 0, SameDayAmount: 0, Scheduled: 0, ScheduledAmount: 0, Unscheduled: 0, UnscheduledAmount: 0, UnscheduledSchedule: 0, UnscheduledDiscuss: 0 };
    const pats = new Set();
    for (const pt of newPats(o, p)) {
      const end = addDays(pt.DateFirstVisit, 30);
      for (const pl of o.procedurelog) {
        if (pl.PatNum !== pt.PatNum || ![1, 2].includes(pl.ProcStatus) || !pl.DateTP || pl.DateTP < pt.DateFirstVisit || pl.DateTP > end) continue;
        if (hyg.has(ix.code.get(pl.CodeNum).ProcCode)) continue;
        const f = fee(pl);
        pats.add(pt.PatNum);
        t.Planned++;
        t.PlannedAmount = r2(t.PlannedAmount + f);
        if (pl.ProcStatus === 2) {
          t.Completed++;
          t.CompletedAmount = r2(t.CompletedAmount + f);
          if (pl.ProcDate === pl.DateTP) (t.SameDay++, (t.SameDayAmount = r2(t.SameDayAmount + f)));
        } else if (pl.AptNum && scheduled.has(pl.AptNum)) (t.Scheduled++, (t.ScheduledAmount = r2(t.ScheduledAmount + f)));
        else {
          t.Unscheduled++;
          t.UnscheduledAmount = r2(t.UnscheduledAmount + f);
          const lv = last.get(pl.PatNum);
          if (lv && pl.DateTP < lv) t.UnscheduledSchedule++;
          else t.UnscheduledDiscuss++;
        }
      }
    }
    t.Patients = pats.size;
    return [t];
  },

  patients_seen(o, ix, p) {
    const done = o.appointment.filter((a) => aptStatus(a) === 2 && day(a.AptDateTime) >= p.from && day(a.AptDateTime) <= p.to && (ix.pat.get(a.PatNum) || {}).PatStatus !== 4);
    return [{ Patients: new Set(done.map((a) => a.PatNum)).size, Visits: done.length }];
  },

  // Raw per-month counts, as the SQL returns them (the report's post adds Net).
  patient_flow(o, ix, p) {
    const L = Math.min(Math.max(Number(p.lapse_months) || 18, 1), 60);
    const visits = o.appointment.filter((a) => aptStatus(a) === 2 && (ix.pat.get(a.PatNum) || {}).PatStatus !== 4).map((a) => ({ PatNum: a.PatNum, D: a.AptDateTime }));
    const out = [];
    for (let ms = `${p.from.slice(0, 7)}-01`; ms <= p.to && out.length < 36; ms = addMonths(ms, 1)) {
      const next = addMonths(ms, 1);
      const before = visits.filter((v) => v.D < next);
      const active = new Set(before.filter((v) => v.D >= addMonths(next, -L)).map((v) => v.PatNum)).size;
      const nw = o.patient.filter((pt) => pt.DateFirstVisit && pt.DateFirstVisit >= ms && pt.DateFirstVisit < next && pt.PatStatus !== 4).length;
      const firstIn = new Map();
      for (const v of before) if (v.D >= ms && (!firstIn.has(v.PatNum) || v.D < firstIn.get(v.PatNum))) firstIn.set(v.PatNum, v.D);
      let returned = 0;
      for (const [pat, first] of firstIn) {
        const prev = before.filter((v) => v.PatNum === pat && v.D < ms).reduce((m, v) => (v.D > m ? v.D : m), "");
        if (prev && prev < addMonths(first.slice(0, 10), -L) + first.slice(10)) returned++;
      }
      const last = new Map();
      for (const v of before) if (!last.has(v.PatNum) || v.D > last.get(v.PatNum)) last.set(v.PatNum, v.D);
      let lost = 0;
      for (const [pat, d] of last) {
        if (d < addMonths(ms, -L) || d >= addMonths(next, -L)) continue;
        if (o.appointment.some((a) => a.PatNum === pat && aptStatus(a) === 1 && a.AptDateTime > d)) continue;
        lost++;
      }
      out.push({ Month: ms.slice(0, 7), Active: active, New_: nw, Returned: returned, Lost: lost, LapseMonths: L });
    }
    return out;
  },

  visit_counts(o, ix, p) {
    const provs = p.providers ? new Set(p.providers) : null;
    const done = o.appointment.filter((a) => aptStatus(a) === 2 && day(a.AptDateTime) >= p.from && day(a.AptDateTime) <= p.to);
    const out = [];
    const days = [...new Set(done.map((a) => day(a.AptDateTime)))].sort();
    for (const d of days) {
      const appts = done.filter((a) => day(a.AptDateTime) === d);
      out.push({ Date: d, ProvNum: 0, Provider: "Office", IsHygienist: 0, Visits: appts.length, Patients: new Set(appts.map((a) => a.PatNum)).size });
      const per = new Map();
      for (const a of appts) {
        for (const pl of o.procedurelog.filter((x) => x.AptNum === a.AptNum && x.ProcStatus === 2)) {
          if (provs && !provs.has(pl.ProvNum)) continue;
          const v = per.get(pl.ProvNum) || { apts: new Set(), pats: new Set() };
          v.apts.add(a.AptNum);
          v.pats.add(a.PatNum);
          per.set(pl.ProvNum, v);
        }
      }
      for (const [prov, v] of [...per.entries()].sort((a, b) => a[0] - b[0])) {
        const pr = ix.prov.get(prov) || {};
        out.push({ Date: d, ProvNum: prov, Provider: pr.Abbr, IsHygienist: pr.IsSecondary ? 1 : 0, Visits: v.apts.size, Patients: v.pats.size });
      }
    }
    return out;
  },

  staff_hours(o, ix, p) {
    const secs = (t) => {
      const neg = String(t).startsWith("-");
      const v = String(t).replace("-", "").split(":").reduce((a, x) => a * 60 + Number(x), 0);
      return neg ? -v : v;
    };
    const by = new Map();
    const add = (d, emp, s) => {
      if (d < p.from || d > p.to) return;
      const r = by.get(d) || { Date: d, S: 0, E: new Set() };
      r.S += s;
      r.E.add(emp);
      by.set(d, r);
    };
    for (const e of o.clockevent || []) {
      if (![0, 1].includes(e.ClockStatus) || !(e.TimeDisplayed2 > e.TimeDisplayed1)) continue;
      const span = (Date.parse(e.TimeDisplayed2.replace(" ", "T") + "Z") - Date.parse(e.TimeDisplayed1.replace(" ", "T") + "Z")) / 1000;
      add(day(e.TimeDisplayed1), e.EmployeeNum, span + secs(e.AdjustIsOverridden ? e.Adjust : e.AdjustAuto));
    }
    for (const t of o.timeadjust || []) add(day(t.TimeEntry), t.EmployeeNum, secs(t.RegHours) + secs(t.OTimeHours));
    return [...by.values()].sort(cmp("Date")).map((r) => ({ Date: r.Date, Hours: Math.round((r.S / 3600) * 100) / 100, Employees: r.E.size }));
  },

  // Raw rows like the real SQL; the report's own post step finds the openings (#75).
  next_openings(o, ix, p, today) {
    const from = p.from || today;
    const to = addDays(from, Math.min(Math.max(Number(p.days), 1), 120));
    const Now_ = `${today} 07:00:00`;
    const inRange = (d) => d >= from && d < to;
    const rows = [];
    const opsOf = (s) => (o.scheduleop || []).filter((x) => x.ScheduleNum === s.ScheduleNum).map((x) => x.OperatoryNum);
    for (const s of o.schedule || []) {
      if (!inRange(s.SchedDate)) continue;
      if (s.SchedType === 2) {
        const def = (o.definition || []).find((d) => d.DefNum === s.BlockoutType);
        for (const op of opsOf(s)) rows.push({ Now_, T: "B", D: s.SchedDate, S: s.StartTime, E: s.StopTime, Op: op, ProvNum: (o.operatory.find((x) => x.OperatoryNum === op) || {}).ProvDentist || 0, BlockType: def ? def.ItemName : null });
      } else if (s.SchedType === 1 && (ix.prov.get(s.ProvNum) || {}).IsSecondary) {
        const ops = opsOf(s).length ? opsOf(s) : o.operatory.filter((x) => x.ProvHygienist === s.ProvNum && !x.IsHidden).map((x) => x.OperatoryNum);
        for (const op of ops) rows.push({ Now_, T: "H", D: s.SchedDate, S: s.StartTime, E: s.StopTime, Op: op, ProvNum: s.ProvNum, BlockType: "" });
      }
    }
    for (const a of o.appointment) {
      if (![1, 2, 4].includes(aptStatus(a)) || !inRange(day(a.AptDateTime))) continue;
      const start = a.AptDateTime.slice(11, 16).split(":").map(Number);
      const end = start[0] * 60 + start[1] + a.Pattern.length * 5;
      rows.push({ Now_, T: "A", D: day(a.AptDateTime), S: a.AptDateTime.slice(11), E: `${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}:00`, Op: a.Op, ProvNum: a.ProvNum, BlockType: "" });
    }
    return rows;
  },

  unsigned_notes(o, ix, p, today) {
    const from = p.from || addDays(today, -Math.min(Math.max(p.days, 1), 3650));
    const to = p.to || today;
    const latest = new Map();
    for (const n of o.procnote) if (!latest.has(n.ProcNum) || latest.get(n.ProcNum).ProcNoteNum < n.ProcNoteNum) latest.set(n.ProcNum, n);
    const rows = o.procedurelog
      .filter((pl) => [2, 3].includes(pl.ProcStatus) && latest.has(pl.ProcNum) && latest.get(pl.ProcNum).Signature === "" && latest.get(pl.ProcNum).Note !== "" && pl.ProcDate >= from && pl.ProcDate <= to && (!p.provider || pl.ProvNum === p.provider))
      .map((pl) => {
        const pt = ix.pat.get(pl.PatNum);
        const c = ix.code.get(pl.CodeNum);
        const pr = ix.prov.get(pl.ProvNum);
        return { ProcNum: pl.ProcNum, PatNum: pl.PatNum, LName: pt.LName, FName: pt.FName, ProcDate: pl.ProcDate, ProcCode: c.ProcCode, Descript: c.Descript, ProvNum: pl.ProvNum, Provider: pr ? pr.Abbr : null, NoteEntered: latest.get(pl.ProcNum).EntryDateTime };
      })
      .sort(cmp("ProcDate", "ProcNum"));
    return p.count_only === "true" ? [{ UnsignedNotes: rows.length }] : rows.slice(0, p.limit);
  },

  // ---- a few of the older reports, for modules that already use them

  planned_procs_with_codes(o, ix, p, today) {
    const codes = new Set(p.codes);
    const c = (pl) => ix.code.get(pl.CodeNum).ProcCode;
    const future = (pl) => scheduledFromToday(ix, today, pl.AptNum);
    const keepAppt = (pl) =>
      p.appointment === "future" ? future(pl) : p.appointment === "none" ? !pl.AptNum : p.appointment === "other" ? pl.AptNum > 0 && !future(pl) : true;
    const rows = o.procedurelog
      .filter((pl) => pl.ProcStatus === 1 && codes.has(c(pl)) && (!p.from_date || pl.ProcDate >= p.from_date) && (!p.before || pl.ProcDate < p.before) && keepAppt(pl))
      .sort(cmp("ProcDate", "ProcNum"));
    if (p.count_only === "true") {
      const by = new Map();
      for (const pl of rows) {
        const k = c(pl);
        if (!by.has(k)) by.set(k, []);
        by.get(k).push(pl);
      }
      return [...by.keys()].sort().map((k) => {
        const list = by.get(k);
        const d = list.map((pl) => pl.ProcDate).sort();
        return {
          ProcCode: k,
          Planned: list.length,
          Patients: new Set(list.map((pl) => pl.PatNum)).size,
          OnFutureAppt: list.filter(future).length,
          NoAppt: list.filter((pl) => !pl.AptNum).length,
          OtherAppt: list.filter((pl) => pl.AptNum > 0 && !future(pl)).length,
          Earliest: d[0],
          Latest: d[d.length - 1],
        };
      });
    }
    const join = (list) => [...new Set(list.map(c))].join(",") || null;
    return rows.slice(0, Math.min(Math.max(p.limit, 1), 5000)).map((pl) => {
      const a = ix.apt.get(pl.AptNum);
      const same = (x) => x.PatNum === pl.PatNum && pl.ToothNum && x.ToothNum === pl.ToothNum;
      return {
        ProcNum: pl.ProcNum,
        PatNum: pl.PatNum,
        ProcCode: c(pl),
        ProcDate: pl.ProcDate,
        ToothNum: pl.ToothNum,
        Surf: pl.Surf,
        ToothRange: pl.ToothRange || "",
        ProcFee: pl.ProcFee,
        AptNum: pl.AptNum,
        AptDateTime: a ? a.AptDateTime : null,
        AptStatus: a ? aptStatus(a) : null,
        OtherPlannedOnTooth: join(o.procedurelog.filter((x) => same(x) && x.ProcStatus === 1 && x.ProcNum !== pl.ProcNum)),
        DoneOnToothSince: join(o.procedurelog.filter((x) => same(x) && x.ProcStatus === 2 && x.ProcDate >= pl.ProcDate)),
      };
    });
  },

  // Raw rows like the real SQL; the report's post groups them into buttons.
  procedure_buttons(o) {
    const cats = new Map((o.definition || []).filter((d) => d.Category === 26 && !d.IsHidden).map((d) => [d.DefNum, d]));
    const code = (n) => (o.procedurecode.find((c) => c.CodeNum === n) || {}).ProcCode || null;
    const rows = [];
    const buttons = (o.procbutton || []).filter((b) => cats.has(b.Category)).sort((a, b) => cats.get(a.Category).ItemOrder - cats.get(b.Category).ItemOrder || a.ItemOrder - b.ItemOrder || a.ProcButtonNum - b.ProcButtonNum);
    for (const b of buttons) {
      const base = { Category: cats.get(b.Category).ItemName, ProcButtonNum: b.ProcButtonNum, Description: b.Description };
      const items = (o.procbuttonitem || []).filter((i) => i.ProcButtonNum === b.ProcButtonNum).sort((x, y) => x.ItemOrder - y.ItemOrder);
      if (!items.length) rows.push(base);
      for (const i of items) {
        const ac = i.AutoCodeNum > 0 ? (o.autocode || []).find((a) => a.AutoCodeNum === i.AutoCodeNum && !a.IsHidden) : null;
        if (!ac) {
          rows.push({ ...base, ProcCode: i.CodeNum > 0 ? code(i.CodeNum) : null });
          continue;
        }
        for (const a of (o.autocodeitem || []).filter((x) => x.AutoCodeNum === ac.AutoCodeNum).sort((x, y) => x.AutoCodeItemNum - y.AutoCodeItemNum)) {
          rows.push({ ...base, ProcCode: i.CodeNum > 0 ? code(i.CodeNum) : null, AutoCodeNum: ac.AutoCodeNum, AutoCode: ac.Description, AutoProcCode: code(a.CodeNum) });
        }
      }
    }
    return rows;
  },

  tooth_numbering() {
    return [{ Value: 0 }];
  },

  operatories(o) {
    return [...o.operatory].sort(cmp("ItemOrder")).map(({ OperatoryNum, OpName, Abbrev, ProvDentist, ProvHygienist, IsHygiene, ClinicNum, IsHidden }) => ({ OperatoryNum, OpName, Abbrev, ProvDentist, ProvHygienist, IsHygiene, ClinicNum, IsHidden }));
  },

  patient_treatment_plan(o, ix, p) {
    return o.procedurelog
      .filter((pl) => pl.PatNum === p.patient && pl.ProcStatus === 1)
      .sort(cmp("ProcDate"))
      .map((pl) => {
        const c = ix.code.get(pl.CodeNum);
        return { ProcNum: pl.ProcNum, ProcCode: c.ProcCode, Descript: c.Descript, ToothNum: pl.ToothNum, Surf: pl.Surf, Fee: fee(pl), ProvNum: pl.ProvNum, AptNum: pl.AptNum, ProcDate: pl.ProcDate };
      });
  },

  production_by_provider(o, ix, p) {
    const by = new Map();
    for (const pl of o.procedurelog) {
      if (pl.ProcStatus !== 2 || pl.ProcDate < p.from || pl.ProcDate > p.to) continue;
      const r = by.get(pl.ProvNum) || { ProvNum: pl.ProvNum, GrossProduction: 0, ProcCount: 0 };
      r.GrossProduction = Math.round((r.GrossProduction + fee(pl)) * 100) / 100;
      r.ProcCount++;
      by.set(pl.ProvNum, r);
    }
    return [...by.values()].sort((a, b) => b.GrossProduction - a.GrossProduction);
  },

  hygiene_exams(o, ix, p) {
    const exams = new Set(p.exam_codes || ["D0120", "D0140", "D0145", "D0150", "D0160", "D0170", "D0180"]);
    const hyg = new Set(p.hygiene_procs || ["D1110", "D1120", "D4341", "D4342", "D4346", "D4355", "D4910"]);
    const code = (pl) => ix.code.get(pl.CodeNum).ProcCode;
    const visits = new Set(o.procedurelog.filter((pl) => pl.ProcStatus === 2 && hyg.has(code(pl))).map((pl) => `${pl.PatNum}|${pl.ProcDate}`));
    const byMonth = p.by === "month";
    const m = new Map();
    for (const pl of o.procedurelog) {
      if (pl.ProcStatus !== 2 || pl.ProcDate < p.from || pl.ProcDate > p.to || !exams.has(code(pl))) continue;
      if ((ix.prov.get(pl.ProvNum) || {}).IsSecondary) continue;
      if (!visits.has(`${pl.PatNum}|${pl.ProcDate}`)) continue;
      const k = byMonth ? `${pl.ProcDate.slice(0, 7)}|${pl.ProvNum}` : String(pl.ProvNum);
      const r = m.get(k) || { ...(byMonth ? { Month: pl.ProcDate.slice(0, 7) } : {}), ProvNum: pl.ProvNum, ExamCount: 0, ExamFees: 0 };
      r.ExamCount++;
      r.ExamFees = Math.round((r.ExamFees + fee(pl)) * 100) / 100;
      m.set(k, r);
    }
    return [...m.values()].sort((a, b) => (byMonth && a.Month !== b.Month ? (a.Month < b.Month ? -1 : 1) : a.ProvNum - b.ProvNum));
  },

  production_by_day(o, ix, p) {
    const by = new Map();
    for (const pl of o.procedurelog) {
      if (pl.ProcStatus !== 2 || pl.ProcDate < p.from || pl.ProcDate > p.to || (p.provider && pl.ProvNum !== p.provider)) continue;
      const r = by.get(pl.ProcDate) || { ProcDate: pl.ProcDate, GrossProduction: 0, ProcCount: 0 };
      r.GrossProduction = Math.round((r.GrossProduction + fee(pl)) * 100) / 100;
      r.ProcCount++;
      by.set(pl.ProcDate, r);
    }
    return [...by.values()].sort(cmp("ProcDate"));
  },

  net_production_by_month(o, ix, p) {
    const by = new Map();
    const add = (d, k, v) => {
      if (!d || d < p.from || d > p.to) return;
      const m = d.slice(0, 7);
      const r = by.get(m) || { Month: m, Gross: 0, Adjustments: 0, WriteOffs: 0 };
      r[k] += v;
      by.set(m, r);
    };
    for (const pl of o.procedurelog) if (pl.ProcStatus === 2) add(pl.ProcDate, "Gross", fee(pl));
    for (const a of o.adjustment) add(a.AdjDate, "Adjustments", a.AdjAmt);
    for (const cp of o.claimproc) if (PAID.includes(cp.Status)) add(cp.ProcDate, "WriteOffs", cp.WriteOff);
    return [...by.values()].sort(cmp("Month"));
  },

  production_by_month(o, ix, p) {
    const by = new Map();
    for (const pl of o.procedurelog) {
      if (pl.ProcStatus !== 2 || pl.ProcDate < p.from || pl.ProcDate > p.to || (p.provider && pl.ProvNum !== p.provider)) continue;
      const month = pl.ProcDate.slice(0, 7);
      const key = `${month}|${pl.ProvNum}`;
      const r = by.get(key) || { Month: month, ProvNum: pl.ProvNum, GrossProduction: 0, ProcCount: 0 };
      r.GrossProduction = Math.round((r.GrossProduction + fee(pl)) * 100) / 100;
      r.ProcCount++;
      by.set(key, r);
    }
    return [...by.values()].sort(cmp("Month", "ProvNum"));
  },

  scheduled_production(o, ix, p) {
    const by = new Map();
    for (const a of o.appointment) {
      const d = day(a.AptDateTime);
      if (aptStatus(a) !== 1 || d < p.from || d > p.to) continue;
      const procs = o.procedurelog.filter((pl) => pl.AptNum === a.AptNum && [1, 2].includes(pl.ProcStatus));
      if (!procs.length) continue;
      const key = `${d}|${a.ProvNum}`;
      const r = by.get(key) || { AptDate: d, ProvNum: a.ProvNum, Appointments: 0, ScheduledProduction: 0 };
      r.Appointments++;
      r.ScheduledProduction = Math.round((r.ScheduledProduction + sum(procs.map(fee))) * 100) / 100;
      by.set(key, r);
    }
    return [...by.values()].sort(cmp("AptDate", "ProvNum"));
  },

  new_patients(o, ix, p) {
    return [{ NewPatients: o.patient.filter((pt) => realDate(pt.DateFirstVisit) && pt.DateFirstVisit >= p.from && pt.DateFirstVisit <= p.to && [0, 2].includes(pt.PatStatus)).length }];
  },

  lab_cases_open(o, ix, p, today) {
    const now = `${today} 12:00:00`;
    const horizon = `${addDays(today, Math.min(Math.max(p.days_ahead, 0), 365))} 12:00:00`;
    return o.labcase
      .filter((lc) => !realDate(lc.DateTimeChecked) && (!p.lab || lc.LaboratoryNum === p.lab))
      .map((lc) => {
        const pt = ix.pat.get(lc.PatNum);
        const a = ix.apt.get(lc.AptNum);
        const lab = ix.lab.get(lc.LaboratoryNum);
        const recd = realDate(lc.DateTimeRecd);
        return {
          LabCaseNum: lc.LabCaseNum,
          PatNum: lc.PatNum,
          LName: pt.LName,
          FName: pt.FName,
          Lab: lab ? lab.Description : null,
          ProvNum: lc.ProvNum,
          DateTimeCreated: lc.DateTimeCreated,
          DateTimeSent: lc.DateTimeSent,
          DateTimeDue: lc.DateTimeDue,
          DateTimeRecd: lc.DateTimeRecd,
          AptNum: lc.AptNum,
          SeatAppt: a ? a.AptDateTime : null,
          AptStatus: a ? aptStatus(a) : null,
          Status: !realDate(lc.DateTimeSent) ? "not_sent" : !recd ? "at_lab" : "received_not_checked",
          Overdue: !recd && realDate(lc.DateTimeDue) && lc.DateTimeDue < now ? 1 : 0,
          SeatRisk: !recd && a && aptStatus(a) === 1 && a.AptDateTime < horizon ? 1 : 0,
          Instructions: lc.Instructions,
        };
      })
      .sort((a, b) => String(a.DateTimeDue).localeCompare(String(b.DateTimeDue)))
      .slice(0, p.limit);
  },
};

/**
 * Rows for one report from the fake office, shaped like the real SQL's output.
 * `params` are the parsed plain values from parseReportParams().raw.
 */
// The money, billing, recall and lab-history reports (issue #42): the demo Open Dental answers
// every report, from the two years of history in fake-office.js addHistory().
const between = (d, p) => d >= p.from && d <= p.to;
const daysBetween = (a, b) => Math.round((new Date(String(b).slice(0, 10)) - new Date(String(a).slice(0, 10))) / 86400000);
const byKey = (rows, key, add) => {
  const m = new Map();
  for (const r of rows) {
    const k = typeof key === "function" ? key(r) : r[key];
    m.set(k, add(m.get(k), r));
  }
  return m;
};
const PAID = [1, 4, 7];
const claimRow = (o, ix, c) => {
  const pt = ix.pat.get(c.PatNum);
  const plan = ix.plan.get(c.PlanNum);
  const ca = plan && ix.carrier.get(plan.CarrierNum);
  return { pt, carrier: ca ? ca.CarrierName : null };
};

Object.assign(FAKES, {
  production_by_code(o, ix, p) {
    const m = byKey(o.procedurelog.filter((pl) => pl.ProcStatus === 2 && between(pl.ProcDate, p)), (pl) => pl.CodeNum, (acc = { Qty: 0, Production: 0 }, pl) => ({ Qty: acc.Qty + 1, Production: acc.Production + fee(pl) }));
    return [...m]
      .map(([CodeNum, v]) => ({ ProcCode: ix.code.get(CodeNum).ProcCode, Descript: ix.code.get(CodeNum).Descript, Qty: v.Qty, Production: sum([v.Production]) }))
      .sort((a, b) => b.Production - a.Production)
      .slice(0, Math.min(Math.max(p.limit, 1), 500));
  },

  procedure_counts(o, ix, p) {
    const codes = new Set(p.codes);
    const m = byKey(
      o.procedurelog.filter((pl) => pl.ProcStatus === 2 && between(pl.ProcDate, p) && codes.has(ix.code.get(pl.CodeNum).ProcCode)),
      (pl) => `${pl.ProcDate}|${pl.CodeNum}`,
      (n = 0) => n + 1
    );
    return [...m]
      .map(([k, Qty]) => {
        const [ProcDate, CodeNum] = k.split("|");
        const c = ix.code.get(Number(CodeNum));
        return { ProcDate, ProcCode: c.ProcCode, Descript: c.Descript, Qty };
      })
      .sort(cmp("ProcDate", "ProcCode"));
  },

  adjustments_by_provider(o, ix, p) {
    const m = byKey(o.adjustment.filter((a) => between(a.AdjDate, p)), "ProvNum", (acc = { s: 0, n: 0 }, a) => ({ s: acc.s + a.AdjAmt, n: acc.n + 1 }));
    return [...m].map(([ProvNum, v]) => ({ ProvNum, Adjustments: sum([v.s]), AdjCount: v.n })).sort(cmp("ProvNum"));
  },

  writeoffs_by_provider(o, ix, p) {
    const date = p.basis === "payment" ? "DateCP" : "ProcDate";
    const m = byKey(o.claimproc.filter((cp) => PAID.includes(cp.Status) && between(cp[date], p)), "ProvNum", (s = 0, cp) => s + cp.WriteOff);
    return [...m].map(([ProvNum, v]) => ({ ProvNum, WriteOffs: sum([v]) })).sort(cmp("ProvNum"));
  },

  patient_payments_by_provider(o, ix, p) {
    const m = byKey((o.paysplit || []).filter((ps) => between(ps.DatePay, p)), "ProvNum", (acc = { s: 0, n: 0 }, ps) => ({ s: acc.s + ps.SplitAmt, n: acc.n + 1 }));
    return [...m].map(([ProvNum, v]) => ({ ProvNum, PatientPayments: sum([v.s]), SplitCount: v.n })).sort(cmp("ProvNum"));
  },

  insurance_payments_by_provider(o, ix, p) {
    const m = byKey(o.claimproc.filter((cp) => PAID.includes(cp.Status) && between(cp.DateCP, p)), "ProvNum", (s = 0, cp) => s + cp.InsPayAmt);
    return [...m].map(([ProvNum, v]) => ({ ProvNum, InsurancePayments: sum([v]) })).sort(cmp("ProvNum"));
  },

  collections_by_month(o, ix, p) {
    const m = new Map();
    const add = (month, pat, ins) => {
      const v = m.get(month) || { pat: 0, ins: 0 };
      m.set(month, { pat: v.pat + pat, ins: v.ins + ins });
    };
    for (const ps of o.paysplit || []) if (between(ps.DatePay, p)) add(ps.DatePay.slice(0, 7), ps.SplitAmt, 0);
    for (const cp of o.claimproc) if (PAID.includes(cp.Status) && between(cp.DateCP, p)) add(cp.DateCP.slice(0, 7), 0, cp.InsPayAmt);
    return [...m]
      .map(([Month, v]) => ({ Month, PatientPayments: sum([v.pat]), InsurancePayments: sum([v.ins]), TotalCollections: sum([v.pat + v.ins]) }))
      .sort(cmp("Month"));
  },

  ar_aging(o, ix, p) {
    return o.patient
      .filter((pt) => pt.Guarantor === pt.PatNum && pt.BalTotal && pt.PatStatus !== 4 && (!p.guarantor || pt.PatNum === p.guarantor) && (p.min_balance === undefined || pt.BalTotal >= p.min_balance))
      .map((pt) => ({ PatNum: pt.PatNum, LName: pt.LName, FName: pt.FName, Bal_0_30: pt.Bal_0_30 || 0, Bal_31_60: pt.Bal_31_60 || 0, Bal_61_90: pt.Bal_61_90 || 0, BalOver90: pt.BalOver90 || 0, InsEst: pt.InsEst || 0, BalTotal: pt.BalTotal, PatPortion: sum([pt.BalTotal - (pt.InsEst || 0)]) }))
      .sort((a, b) => b.BalTotal - a.BalTotal)
      .slice(0, Math.min(Math.max(p.limit, 1), 5000));
  },

  ar_aging_totals(o) {
    const g = o.patient.filter((pt) => pt.Guarantor === pt.PatNum && pt.PatStatus !== 4);
    const t = (k) => sum(g.map((pt) => pt[k] || 0));
    return [{ Bal_0_30: t("Bal_0_30"), Bal_31_60: t("Bal_31_60"), Bal_61_90: t("Bal_61_90"), BalOver90: t("BalOver90"), InsEst: t("InsEst"), BalTotal: t("BalTotal"), CreditBalances: sum(g.map((pt) => (pt.BalTotal < 0 ? pt.BalTotal : 0))) }];
  },

  outstanding_claims(o, ix, p, today) {
    return (o.claim || [])
      .filter((c) => c.ClaimStatus === "S" && ["P", "S"].includes(c.ClaimType) && daysBetween(c.DateSent, today) >= p.min_days)
      .map((c) => {
        const { pt, carrier } = claimRow(o, ix, c);
        return { ClaimNum: c.ClaimNum, PatNum: c.PatNum, LName: pt.LName, FName: pt.FName, CarrierName: carrier, DateService: c.DateService, DateSent: c.DateSent, DaysOut: daysBetween(c.DateSent, today), ClaimFee: c.ClaimFee, InsPayEst: c.InsPayEst, ClaimType: c.ClaimType };
      })
      .sort((a, b) => b.DaysOut - a.DaysOut)
      .slice(0, Math.min(Math.max(p.limit, 1), 5000));
  },

  // #158: claims to follow up (sent, no answer; received $0 or short).
  claims_followup(o, ix, p, today) {
    const pats = p.patients ? new Set(p.patients) : null;
    const remarks = (n) => o.claimproc.filter((cp) => cp.ClaimNum === n && cp.Remarks).length;
    const kindOrder = { zero: 0, short: 1, unpaid: 2 };
    return (o.claim || [])
      .filter((c) => ["P", "S"].includes(c.ClaimType) && (!pats || pats.has(c.PatNum)))
      .filter((c) => (c.ClaimStatus === "S" && daysBetween(c.DateSent, today) >= p.unpaid_days) || (c.ClaimStatus === "R" && c.DateReceived >= addDays(today, -p.received_days) && c.InsPayAmt < c.InsPayEst))
      .map((c) => {
        const { pt, carrier } = claimRow(o, ix, c);
        const Kind = c.ClaimStatus === "S" ? "unpaid" : c.InsPayAmt <= 0 ? "zero" : "short";
        return { Kind, ClaimNum: c.ClaimNum, PatNum: c.PatNum, LName: pt.LName, FName: pt.FName, CarrierName: carrier, ClaimType: c.ClaimType, DateService: c.DateService, DateSent: c.DateSent, DateReceived: c.DateReceived, DaysOut: daysBetween(c.DateSent, today), ClaimFee: c.ClaimFee, InsPayEst: c.InsPayEst, InsPayAmt: c.InsPayAmt, Short: c.InsPayEst - c.InsPayAmt, ClaimNote: c.ClaimNote || "", ReasonUnderPaid: c.ReasonUnderPaid || "", CorrectionType: 0, AttachedFlags: "", Attachments: 0, ProcsWithRemarks: remarks(c.ClaimNum), AsOf: today };
      })
      .sort((a, b) => kindOrder[a.Kind] - kindOrder[b.Kind] || (a.DateService < b.DateService ? -1 : a.DateService > b.DateService ? 1 : a.ClaimNum - b.ClaimNum))
      .slice(0, p.limit);
  },

  claim_detail(o, ix, p) {
    const c = (o.claim || []).find((x) => x.ClaimNum === p.claim && x.PatNum === p.patient);
    if (!c) return [];
    const { carrier } = claimRow(o, ix, c);
    const lastNote = (procNum) => (o.procnote.filter((n) => n.ProcNum === procNum).sort((a, b) => b.ProcNoteNum - a.ProcNoteNum)[0] || {}).Note || null;
    const lastOf = (codes, before) => o.procedurelog.filter((x) => x.PatNum === c.PatNum && [2, 3, 4].includes(x.ProcStatus) && x.ProcDate <= before && codes.includes(ix.code.get(x.CodeNum).ProcCode)).map((x) => x.ProcDate).sort().pop() || null;
    return o.claimproc
      .filter((cp) => cp.ClaimNum === c.ClaimNum && cp.ProcNum > 0)
      .map((cp) => {
        const pl = o.procedurelog.find((x) => x.ProcNum === cp.ProcNum);
        const code = ix.code.get(pl.CodeNum);
        const group = (o.procgroupitem || []).find((g) => g.ProcNum === cp.ProcNum);
        const prev = o.procedurelog.filter((x) => x.PatNum === c.PatNum && x.CodeNum === pl.CodeNum && [2, 3, 4].includes(x.ProcStatus) && x.ProcDate < pl.ProcDate).map((x) => x.ProcDate).sort().pop() || null;
        return { ClaimNum: c.ClaimNum, PatNum: c.PatNum, ClaimStatus: c.ClaimStatus, ClaimType: c.ClaimType, CarrierName: carrier, DateService: c.DateService, DateSent: c.DateSent, DateReceived: c.DateReceived, ClaimNote: c.ClaimNote || "", ReasonUnderPaid: c.ReasonUnderPaid || "", CorrectionType: 0, AttachedFlags: "", Attachments: 0, ProcNum: cp.ProcNum, ProcCode: code.ProcCode, Descript: code.Descript, ToothNum: pl.ToothNum, Surf: pl.Surf, FeeBilled: pl.ProcFee, InsPayEst: cp.InsPayEst, InsPayAmt: cp.InsPayAmt, WriteOff: cp.WriteOff, Remarks: cp.Remarks || "", ProcNote: lastNote(cp.ProcNum), GroupNote: group ? lastNote(group.GroupNum) : null, PrevSameCode: prev, LastPerioChart: null, LastBWX: lastOf(XRAY_CATEGORIES.BWX, c.DateService), LastFMX: lastOf(XRAY_CATEGORIES.FMX, c.DateService), LastPANO: lastOf(XRAY_CATEGORIES.PANO, c.DateService) };
      });
  },

  preauths(o, ix, p, today) {
    const from = p.from || addMonths(today, -12);
    const pats = p.patients ? new Set(p.patients) : null;
    return (o.claim || [])
      .filter((c) => c.ClaimType === "PreAuth" && c.DateService >= from && (!pats || pats.has(c.PatNum)))
      .map((c) => {
        const { pt, carrier } = claimRow(o, ix, c);
        const codes = o.claimproc.filter((cp) => cp.ClaimNum === c.ClaimNum).map((cp) => ix.code.get(o.procedurelog.find((x) => x.ProcNum === cp.ProcNum).CodeNum).ProcCode);
        return { ClaimNum: c.ClaimNum, PatNum: c.PatNum, LName: pt.LName, FName: pt.FName, CarrierName: carrier, ClaimStatus: c.ClaimStatus, DateService: c.DateService, DateSent: c.DateSent, DateReceived: c.DateReceived, ClaimFee: c.ClaimFee, InsPayEst: c.InsPayEst, Codes: codes.join(","), AsOf: today };
      })
      .sort((a, b) => (a.DateService < b.DateService ? 1 : a.DateService > b.DateService ? -1 : a.ClaimNum - b.ClaimNum))
      .slice(0, p.limit);
  },

  unsent_claims(o, ix) {
    return (o.claim || [])
      .filter((c) => ["U", "W", "H"].includes(c.ClaimStatus))
      .map((c) => {
        const { pt, carrier } = claimRow(o, ix, c);
        return { ClaimNum: c.ClaimNum, PatNum: c.PatNum, LName: pt.LName, FName: pt.FName, CarrierName: carrier, DateService: c.DateService, ClaimStatus: c.ClaimStatus, ClaimFee: c.ClaimFee, ClaimType: c.ClaimType };
      })
      .sort(cmp("DateService"));
  },

  recall_overdue(o, ix, p, today) {
    const rt = new Map((o.recalltype || []).map((t) => [t.RecallTypeNum, t]));
    const pats = p.patients ? new Set(p.patients) : null;
    return (o.recall || [])
      .filter((r) => r.DateDue < today && realDate(r.DateDue) && !realDate(r.DateScheduled) && !r.IsDisabled && (ix.pat.get(r.PatNum) || {}).PatStatus === 0 && (!pats || pats.has(r.PatNum)))
      .map((r) => {
        const pt = ix.pat.get(r.PatNum);
        return { PatNum: r.PatNum, LName: pt.LName, FName: pt.FName, RecallType: rt.get(r.RecallTypeNum).Description, DateDue: r.DateDue, HmPhone: pt.HmPhone, WirelessPhone: pt.WirelessPhone, Email: pt.Email };
      })
      .sort(cmp("DateDue"))
      .slice(0, Math.min(Math.max(p.limit, 1), 5000));
  },

  recall_totals(o, ix, p, today) {
    const types = new Set((o.recalltype || []).filter((t) => ["Prophy", "Child Prophy", "Perio"].includes(t.Description)).map((t) => t.RecallTypeNum));
    const due = new Map();
    for (const r of o.recall || []) {
      if (!types.has(r.RecallTypeNum) || r.IsDisabled || !realDate(r.DateDue) || (ix.pat.get(r.PatNum) || {}).PatStatus !== 0) continue;
      if (!due.has(r.PatNum) || r.DateDue < due.get(r.PatNum)) due.set(r.PatNum, r.DateDue);
    }
    const booked = new Set(o.appointment.filter((a) => aptStatus(a) === 1 && day(a.AptDateTime) >= today).map((a) => a.PatNum));
    const months = Math.min(Number(p.seen_within_months), 240);
    if (months > 0) {
      const since = addMonths(today, -months);
      const seen = new Set(o.procedurelog.filter((pl) => pl.ProcStatus === 2 && pl.ProcDate >= since).map((pl) => pl.PatNum));
      for (const pat of [...due.keys()]) if (!seen.has(pat)) due.delete(pat);
    }
    const six = addMonths(today, -6);
    const t = { AsOf: today, PatientsWithRecall: 0, DueOrOverdue: 0, DueWithAppointment: 0, DueWithoutAppointment: 0, OverdueOver6Months: 0, WithFutureAppointment: 0 };
    for (const [pat, d] of due) {
      const b = booked.has(pat);
      t.PatientsWithRecall++;
      if (b) t.WithFutureAppointment++;
      if (d <= today) (t.DueOrOverdue++, b ? t.DueWithAppointment++ : t.DueWithoutAppointment++);
      if (d < six) t.OverdueOver6Months++;
    }
    return [t];
  },

  reappointment_rate(o, ix, p) {
    const codes = new Set(["D1110", "D1120", "D4346", "D4910"]);
    const isHyg = (pl) => codes.has((ix.code.get(pl.CodeNum) || {}).ProcCode);
    const visits = new Set(o.procedurelog.filter((pl) => pl.ProcStatus === 2 && isHyg(pl) && pl.ProcDate >= p.from && pl.ProcDate <= p.to).map((pl) => `${pl.PatNum}|${pl.ProcDate}`));
    const hygAppts = new Set(o.procedurelog.filter((pl) => pl.AptNum && isHyg(pl)).map((pl) => pl.AptNum));
    const months = new Map();
    let back = 0;
    for (const v of visits) {
      const [pat, d] = v.split("|");
      const made = (a) => day(a.SecDateTEntry || a.AptDateTime) <= d || !a.SecDateTEntry; // the demo has no creation date: any later visit counts
      const ok = o.appointment.some((a) => a.PatNum === Number(pat) && [1, 2, 3, 5].includes(aptStatus(a)) && day(a.AptDateTime) > d && hygAppts.has(a.AptNum) && made(a));
      if (ok) back++;
      const m = months.get(d.slice(0, 7)) || { Month: d.slice(0, 7), HygieneVisits: 0, Reappointed: 0 };
      m.HygieneVisits++;
      if (ok) m.Reappointed++;
      months.set(m.Month, m);
    }
    if (p.by === "month") return [...months.values()].sort(cmp("Month"));
    return [{ FromDate: p.from, ToDate: p.to, HygieneVisits: visits.size, Reappointed: back }];
  },

  recall_for_patients(o, ix, p) {
    const want = new Set((Array.isArray(p.patients) ? p.patients : String(p.patients).split(",")).map(Number));
    const types = new Map((o.recalltype || []).filter((t) => ["Prophy", "Child Prophy", "Perio"].includes(t.Description)).map((t) => [t.RecallTypeNum, t.Description]));
    return o.patient
      .filter((pt) => want.has(pt.PatNum))
      .sort((a, b) => a.PatNum - b.PatNum)
      .map((pt) => {
        const r = (o.recall || [])
          .filter((x) => x.PatNum === pt.PatNum && types.has(x.RecallTypeNum) && !x.IsDisabled && realDate(x.DateDue))
          .sort((a, b) => (a.DateDue < b.DateDue ? -1 : a.DateDue > b.DateDue ? 1 : a.RecallNum - b.RecallNum))[0];
        const next = o.appointment
          .filter((a) => a.PatNum === pt.PatNum && aptStatus(a) === 1 && day(a.AptDateTime) > p.date)
          .map((a) => a.AptDateTime)
          .sort()[0];
        return { PatNum: pt.PatNum, RecallType: r ? types.get(r.RecallTypeNum) : null, RecallDue: r ? r.DateDue : null, NextVisit: next || null };
      });
  },

  patient_recall(o, ix, p) {
    const rt = new Map((o.recalltype || []).map((t) => [t.RecallTypeNum, t]));
    return (o.recall || []).filter((r) => r.PatNum === p.patient).map((r) => ({ PatNum: r.PatNum, RecallType: rt.get(r.RecallTypeNum).Description, DateDue: r.DateDue, DateScheduled: r.DateScheduled, IsDisabled: r.IsDisabled }));
  },

  lab_turnaround(o, ix, p) {
    const done = o.labcase.filter((lc) => realDate(lc.DateTimeSent) && realDate(lc.DateTimeRecd) && between(day(lc.DateTimeSent), p));
    const m = byKey(done, "LaboratoryNum", (acc = [], lc) => [...acc, lc]);
    return [...m]
      .map(([labNum, cases]) => {
        const days = cases.map((lc) => daysBetween(lc.DateTimeSent, lc.DateTimeRecd));
        return {
          Lab: ix.lab.get(labNum).Description,
          Cases: cases.length,
          AvgDays: Math.round((days.reduce((a, b) => a + b, 0) / days.length) * 10) / 10,
          MaxDays: Math.max(...days),
          ReturnedLate: cases.filter((lc) => realDate(lc.DateTimeDue) && lc.DateTimeRecd > lc.DateTimeDue).length,
        };
      })
      .sort((a, b) => b.AvgDays - a.AvgDays);
  },

  lab_cases_unreceived_completed(o, ix, p) {
    const rows = o.labcase
      .map((lc) => ({ lc, a: ix.apt.get(lc.AptNum) }))
      .filter(({ lc, a }) => a && !realDate(lc.DateTimeRecd) && aptStatus(a) === 2 && (!p.before || a.AptDateTime < p.before))
      .sort((x, y) => (x.a.AptDateTime < y.a.AptDateTime ? -1 : x.a.AptDateTime > y.a.AptDateTime ? 1 : x.lc.LabCaseNum - y.lc.LabCaseNum));
    if (p.count_only === "true") {
      const d = rows.map(({ a }) => day(a.AptDateTime));
      return [{ Cases: rows.length, NeverSent: rows.filter(({ lc }) => !realDate(lc.DateTimeSent)).length, EarliestAppt: d[0] || null, LatestAppt: d[d.length - 1] || null }];
    }
    return rows.slice(0, Math.min(Math.max(p.limit, 1), 5000)).map(({ lc, a }) => ({ LabCaseNum: lc.LabCaseNum, PatNum: lc.PatNum, ApptDate: day(a.AptDateTime), AptNum: lc.AptNum, NeverSent: realDate(lc.DateTimeSent) ? 0 : 1, Lab: (ix.lab.get(lc.LaboratoryNum) || {}).Description || null }));
  },

  lab_cases_received_on_appointment_date(o, ix, p) {
    const rows = o.labcase
      .map((lc) => ({ lc, a: ix.apt.get(lc.AptNum) }))
      .filter(({ lc, a }) => a && lc.DateTimeRecd === a.AptDateTime && aptStatus(a) === 2 && (!p.before || a.AptDateTime < p.before))
      .sort((x, y) => (x.a.AptDateTime < y.a.AptDateTime ? -1 : x.a.AptDateTime > y.a.AptDateTime ? 1 : x.lc.LabCaseNum - y.lc.LabCaseNum));
    if (p.count_only === "true") {
      const d = rows.map(({ a }) => day(a.AptDateTime));
      return [{ Cases: rows.length, EarliestAppt: d[0] || null, LatestAppt: d[d.length - 1] || null }];
    }
    return rows.slice(0, Math.min(Math.max(p.limit, 1), 5000)).map(({ lc, a }) => ({ LabCaseNum: lc.LabCaseNum, PatNum: lc.PatNum, AptNum: lc.AptNum, ApptDateTime: a.AptDateTime, DateTimeRecd: lc.DateTimeRecd, Lab: (ix.lab.get(lc.LaboratoryNum) || {}).Description || null }));
  },

  lab_case_numbers(o, ix, p) {
    const after = Math.max(Number(p.after) || 0, 0);
    return o.labcase
      .map((lc) => lc.LabCaseNum)
      .filter((n) => n > after)
      .sort((a, b) => a - b)
      .slice(0, Math.min(Math.max(Number(p.limit) || 5000, 1), 5000))
      .map((n) => ({ LabCaseNum: n }));
  },

  lab_cases_for_sync(o, ix, p, today) {
    const keep = `${addDays(today, -p.keep_days)} 00:00:00`;
    return o.labcase
      .filter((lc) => lc.DateTimeCreated >= p.since && (!realDate(lc.DateTimeChecked) || lc.DateTimeChecked >= keep))
      .sort((a, b) => (a.DateTimeCreated < b.DateTimeCreated ? -1 : a.DateTimeCreated > b.DateTimeCreated ? 1 : a.LabCaseNum - b.LabCaseNum))
      .slice(0, Math.min(Math.max(p.limit, 1), 5000))
      .map((lc) => {
        const pt = ix.pat.get(lc.PatNum);
        const a = ix.apt.get(lc.AptNum);
        const pr = ix.prov.get(lc.ProvNum);
        return {
          LabCaseNum: lc.LabCaseNum,
          PatNum: lc.PatNum,
          FirstInitial: String(pt.FName).trim().slice(0, 1),
          LastName: String(pt.LName).trim(),
          LaboratoryNum: lc.LaboratoryNum,
          Lab: (ix.lab.get(lc.LaboratoryNum) || {}).Description || null,
          Provider: pr ? pr.Abbr : null,
          DateTimeCreated: lc.DateTimeCreated,
          DateTimeSent: lc.DateTimeSent,
          DateTimeDue: lc.DateTimeDue,
          DateTimeRecd: lc.DateTimeRecd,
          DateTimeChecked: lc.DateTimeChecked,
          AptNum: lc.AptNum,
          SeatAppt: a ? a.AptDateTime : null,
          SeatStatus: a ? aptStatus(a) : null,
          Cancelled: /^CANCELLED/.test(String(lc.Instructions || "").trimStart()) ? 1 : 0,
          Instructions: String(lc.Instructions || "").slice(0, 2000),
        };
      });
  },
});

// Every report now has a demo answer (issue #42); kept for older callers.
const DEMO_DATABASE_ONLY = [];

function fakeReportRows(office, name, params, { limit } = {}) {
  const fn = Object.prototype.hasOwnProperty.call(FAKES, name) ? FAKES[name] : null;
  if (!fn && DEMO_DATABASE_ONLY.includes(name)) {
    throw new ODError(`The fake demo has no data for report "${name}": it comes from Open Dental's demo database. Use the design-stage gateway (docs/truenas.md) for it.`, { code: "not_implemented" });
  }
  if (!fn) {
    throw new ODError(`The demo gateway has no fake data for report "${name}" yet. Ask the Connector agent (open a "Report request: ${name}" issue).`, { code: "not_implemented" });
  }
  let rows = fn(office, index(office), params, office.today);
  const truncated = !!limit && rows.length > limit;
  if (limit) rows = rows.slice(0, limit);
  return { rows: JSON.parse(JSON.stringify(rows)), truncated };
}

function history(o, ix, p, today, CATS) {
    const who = p.patients
      ? p.patients.filter((n) => ix.pat.has(n))
      : [...new Set(o.appointment.filter((a) => day(a.AptDateTime) === p.date && [1, 2].includes(aptStatus(a))).map((a) => a.PatNum))];
    const tenYears = addMonths(today, -120);
    const rows = [];
    for (const patNum of who) {
      const pt = ix.pat.get(patNum);
      const ins = primaryPlan(o, ix, patNum);
      for (const [cat, codes] of Object.entries(CATS)) {
        const set = new Set(codes);
        const dates = [
          ...new Set(
            o.procedurelog
              .filter((pl) => pl.PatNum === patNum && [2, 3, 4].includes(pl.ProcStatus) && set.has(ix.code.get(pl.CodeNum).ProcCode) && pl.ProcDate >= tenYears)
              .map((pl) => ["D4341", "D4342"].includes(ix.code.get(pl.CodeNum).ProcCode) && pl.Surf ? `${pl.ProcDate}@${pl.Surf}` : pl.ProcDate)
          ),
        ].sort().reverse();
        let frequency = null;
        if (ins) {
          const b = o.benefit
            .filter((x) => x.BenefitType === 5 && (x.PlanNum === ins.plan.PlanNum || x.PatPlanNum === ins.pp.PatPlanNum) && [1, 4, 5].includes(x.QuantityQualifier) && x.CodeNum && set.has(ix.code.get(x.CodeNum).ProcCode))
            .sort((a, c) => c.PatPlanNum - a.PatPlanNum || a.BenefitNum - c.BenefitNum)[0];
          if (b) frequency = `${b.Quantity}|${b.QuantityQualifier}|${b.TimePeriod}`;
        }
        rows.push({ PatNum: patNum, LName: pt.LName, FName: pt.FName, Category: cat, Dates: dates.join(",") || null, Carrier: ins ? ins.carrier.CarrierName : null, MonthRenew: ins ? ins.plan.MonthRenew : null, Frequency: frequency, AsOf: today });
      }
    }
    const order = Object.keys(CATS);
    return rows.sort((a, b) => cmp("LName", "FName", "PatNum")(a, b) || order.indexOf(a.Category) - order.indexOf(b.Category)).slice(0, p.limit);
  }

module.exports = { fakeReportRows, FAKE_REPORTS: Object.keys(FAKES), DEMO_DATABASE_ONLY };
