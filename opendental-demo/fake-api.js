"use strict";
const { seedDocuments } = require("./fake-documents");

// Open Dental saves surfaces in its own order: "DO" becomes "OD" (dental-office-suite#6).
const surfOrder = (v) => (/^(U|L|UR|UL|LR|LL|[1-6])$/.test(String(v || "").toUpperCase()) ? String(v).toUpperCase() : [...String(v || "").toUpperCase()].sort((x, y) => "MOIDBFVL".indexOf(x) - "MOIDBFVL".indexOf(y)).join(""));
/** Open Dental's Surf rules by treatment area (live, 2026-12-16, opendental-claude#151). */
// Like Open Dental (#165): surfaces are checked per tooth: front teeth take F and I, back teeth B and O.
const FRONT = new Set(["6", "7", "8", "9", "10", "11", "22", "23", "24", "25", "26", "27", "C", "D", "E", "F", "G", "H", "M", "N", "O", "P", "Q", "R"]);
const surfRule = (c, surf, tooth) => {
  const s = String(surf || "").toUpperCase();
  const area = c && c.TreatArea;
  const front = FRONT.has(String(tooth || "").toUpperCase());
  if (area === "Surf" && !(front ? /^[MIDFLV]+$/ : /^[MODBLV]+$/).test(s)) return "The treatment area for this procedure code requires a Surf with at least one of the following: B/F, V, M, O/I, D, L";
  if (area === "Arch" && !/^(U|L)$/.test(s)) return "The treatment area for this procedure code requires a Surf of U or L.";
  if (area === "Quad" && !/^(UR|UL|LR|LL)$/.test(s)) return "The treatment area for this procedure code requires a Surf of UR, UL, LR or LL.";
  if (area === "Sextant" && !/^[1-6]$/.test(s)) return "The treatment area for this procedure code requires a Surf of 1-6.";
  return null;
};
/**
 * Open Dental API routes over the fake office, for test/fake-od.js's onRequest
 * hook. Reads come from the office tables; writes (plan a procedure, change its
 * status or priority, add a note or group note, treatment plans, tooth chart)
 * change them, so the demo reports reflect what a module just wrote. It all
 * lives in memory and starts over when the demo gateway restarts.
 *
 * Shapes follow Open Dental's API: status words ("TP", "Scheduled"),
 * "true"/"false" strings, "yyyy-MM-dd HH:mm:ss" date-times.
 */

// Open Dental hands out lists 100 rows at a time, oldest first (issue #71).
const PAGE = 100;
const PROC_STATUS = { 1: "TP", 2: "C", 3: "EC", 4: "EO", 5: "R", 6: "D", 7: "Cn", 8: "TPi" };
const PROC_NUM = Object.fromEntries(Object.entries(PROC_STATUS).map(([k, v]) => [v, Number(k)]));
const APT_STATUS = { 1: "Scheduled", 2: "Complete", 3: "UnschedList", 4: "ASAP", 5: "Broken", 6: "Planned", 7: "PtNote", 8: "PtNoteCompleted" };
const PAT_STATUS = { 0: "Patient", 1: "NonPatient", 2: "Inactive", 3: "Archived", 4: "Deceased", 5: "Prospective" };
const tf = (v) => (v ? "true" : "false");

// Open Dental API words for coded insurance values (their position is the database number).
const RELATIONSHIP = ["Self", "Spouse", "Child", "Employee", "HandicapDep", "SignifOther", "InjuredPlantiff", "LifePartner", "Dependent"];
const BENEFIT_TYPE = ["ActiveCoverage", "CoInsurance", "Deductible", "CoPayment", "Exclusions", "Limitations", "WaitingPeriod"];
const TIME_PERIOD = ["None", "ServiceYear", "CalendarYear", "Lifetime", "Years", "NumberInLast12Months"];
const QUANTITY_QUALIFIER = ["None", "NumberOfServices", "AgeLimit", "Visits", "Years", "Months"];
const COVERAGE_LEVEL = ["None", "Individual", "Family"];
const CARRIER_FIELDS = { CarrierName: "text", ElectID: "text", Phone: "text", Address: "text", Address2: "text", City: "text", State: "text", Zip: "text" };
const PLAN_FIELDS = { GroupName: "text", GroupNum: "text", PlanNote: "text", MonthRenew: "int", PlanType: "plantype", CarrierNum: "int" };
const SUB_FIELDS = { PlanNum: "int", Subscriber: "int", SubscriberID: "text", DateEffective: "date", DateTerm: "date", BenefitNotes: "text", SubscNote: "text" };
const PATPLAN_FIELDS = { InsSubNum: "int", Ordinal: "int", Relationship: RELATIONSHIP, PatID: "text" };
const BENEFIT_FIELDS = { PlanNum: "int", PatPlanNum: "int", CovCatNum: "int", BenefitType: BENEFIT_TYPE, Percent: "int", MonetaryAmt: "int", TimePeriod: TIME_PERIOD, QuantityQualifier: QUANTITY_QUALIFIER, Quantity: "int", CodeNum: "int", procCode: "proccode", CodeGroupNum: "int", CoverageLevel: COVERAGE_LEVEL };

function createFakeApi(office) {
  const o = office;
  // Auto Notes (templates, no patient data); writable like Open Dental 22.3+, no DELETE (#138).
  if (!o.autonote) {
    o.autonote = [
      { AutoNoteNum: 1, AutoNoteName: "Crown prep", MainText: "Crown prep #[Prompt:\"Tooth\"]. Shade [Prompt:\"Shade\"]. Temp cemented with [Prompt:\"Temp cement\"].", Category: 0 },
      { AutoNoteNum: 2, AutoNoteName: "Adult prophy", MainText: "Adult prophy. Home care: [Prompt:\"Home care\"].", Category: 0 },
      { AutoNoteNum: 3, AutoNoteName: "Composite", MainText: "Composite #[Prompt:\"Tooth\"] [Prompt:\"Surfaces\"]. Shade [Prompt:\"Shade\"]. Etch, bond, cured. Occlusion checked.", Category: 0 },
      { AutoNoteNum: 4, AutoNoteName: "Periodic exam", MainText: "Periodic exam. Oral cancer screening negative. Findings: [Prompt:\"Findings\"].", Category: 0 },
    ];
    o.autonotecontrol = [
      { AutoNoteControlNum: 1, Descript: "Tooth", ControlType: "Text", ControlLabel: "Tooth", ControlOptions: "" },
      { AutoNoteControlNum: 2, Descript: "Shade", ControlType: "OneResponse", ControlLabel: "Shade", ControlOptions: "A1\r\nA2\r\nA3\r\nB1" },
      { AutoNoteControlNum: 3, Descript: "Temp cement", ControlType: "OneResponse", ControlLabel: "Temp cement", ControlOptions: "TempBond\r\nIntegrity" },
      { AutoNoteControlNum: 4, Descript: "Home care", ControlType: "OneResponse", ControlLabel: "Home care", ControlOptions: "Good\r\nFair\r\nPoor" },
      { AutoNoteControlNum: 5, Descript: "Surfaces", ControlType: "Text", ControlLabel: "Surfaces", ControlOptions: "" },
      { AutoNoteControlNum: 6, Descript: "Findings", ControlType: "Text", ControlLabel: "Findings", ControlOptions: "" },
    ];
  }
  // Fees (#142): schedule 1 holds each code's demo fee; providers use it, patients and plans have none.
  if (!o.fee) {
    o.fee = o.procedurecode.filter((c) => Number(c.Fee) > 0).map((c, i) => ({ FeeNum: i + 1, FeeSched: 1, CodeNum: c.CodeNum, Amount: Number(c.Fee), ClinicNum: 0, ProvNum: 0 }));
  }
  for (const pr of o.provider || []) if (pr.FeeSched === undefined) pr.FeeSched = 1;
  seedDocuments(o); // Imaging documents (#147)
  if (!o.procgroupitem) o.procgroupitem = [];
  if (!o.prefs) o.prefs = { ProcGroupNoteDoesAggregate: "1" };
  // The attached procedures' latest non-empty notes, joined, when "aggregate" is on.
  const aggregateNotes = (groupNum) => {
    if (o.prefs.ProcGroupNoteDoesAggregate !== "1") return "";
    return o.procgroupitem
      .filter((g) => g.GroupNum === groupNum)
      .map((g) => (o.procnote.filter((n) => n.ProcNum === g.ProcNum).sort((a, c) => c.ProcNoteNum - a.ProcNoteNum)[0] || {}).Note || "")
      .filter((t) => t.trim())
      .join("\r\n");
  };
  const next = (table, key) => Math.max(0, ...o[table].map((r) => r[key])) + 1;
  const code = (n) => o.procedurecode.find((c) => c.CodeNum === n);
  const codeByProc = (c) => o.procedurecode.find((x) => x.ProcCode.toUpperCase() === String(c || "").toUpperCase());
  const def = (n) => o.definition.find((d) => d.DefNum === n);
  const now = () => `${o.today} ${new Date().toTimeString().slice(0, 8)}`;

  const patientOut = (p) => ({ ...p, PatStatus: PAT_STATUS[p.PatStatus] || p.PatStatus, priProvAbbr: (o.provider.find((x) => x.ProvNum === p.PriProv) || {}).Abbr || "" });
  const procOut = (pl) => {
    const c = code(pl.CodeNum) || {};
    const pri = def(pl.Priority);
    return { ...pl, ProcStatus: PROC_STATUS[pl.ProcStatus] || pl.ProcStatus, procCode: c.ProcCode, descript: c.Descript, priority: pri ? pri.ItemName : "", ProcFee: String(pl.ProcFee) };
  };
  const aptOut = (a) => {
    const c = def(a.Confirmed);
    return { ...a, AptStatus: APT_STATUS[a.AptStatus] || a.AptStatus, confirmed: c ? c.ItemName : "", IsHygiene: tf(a.IsHygiene), IsNewPatient: tf(a.IsNewPatient) };
  };
  const status = (v) => (typeof v === "number" ? v : PROC_NUM[String(v)] || null);

  const ok = (body, st = 200) => ({ status: st, body });
  const notFound = (what) => ({ status: 404, body: { message: `${what} not found` } });
  const bad = (message) => ({ status: 400, body: { message } });
  // Copy the allowed fields of a POST/PUT body onto a row; word enums become numbers. Returns an error answer, or null.
  const put = (target, body, fields) => {
    const row = { ...target }; // all or nothing, like Open Dental
    for (const [k, v] of Object.entries(body || {})) {
      if (v === undefined) continue;
      const f = fields[k];
      if (!f) return bad(`${k} is not a field you can set here.`);
      if (f === "text") row[k] = k === "Phone" ? String(v).replace(/\)\s+/, ")") : String(v); // Open Dental drops the space after ")"
      else if (f === "int") {
        if (!Number.isFinite(Number(v))) return bad(`${k} must be a number.`);
        row[k] = Number(v);
      } else if (f === "date") {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return bad(`${k} must be yyyy-MM-dd.`);
        row[k] = String(v);
      } else if (Array.isArray(f)) {
        const i = f.indexOf(String(v));
        if (i < 0) return bad(`${k} must be one of ${f.join(", ")}.`);
        row[k] = i;
      } else if (f === "plantype") {
        if (!["", "p", "f", "c"].includes(String(v))) return bad('PlanType must be "", "p", "f" or "c".');
        row[k] = String(v);
      } else if (f === "proccode") {
        const c = o.procedurecode.find((x) => x.ProcCode === String(v));
        if (!c) return bad(`procCode ${v} not found.`);
        row.CodeNum = c.CodeNum;
      }
    }
    Object.assign(target, row);
    return null;
  };
  const planOut = (x) => ({ ...x, IsHidden: "false" });
  const patplanOut = (x) => ({ ...x, Relationship: RELATIONSHIP[x.Relationship] || "Self", IsPending: "false" });
  const benefitOut = (x) => ({
    ...x,
    BenefitType: BENEFIT_TYPE[x.BenefitType],
    TimePeriod: TIME_PERIOD[x.TimePeriod],
    QuantityQualifier: QUANTITY_QUALIFIER[x.QuantityQualifier],
    CoverageLevel: COVERAGE_LEVEL[x.CoverageLevel],
    procCode: x.CodeNum ? (o.procedurecode.find((c) => c.CodeNum === x.CodeNum) || {}).ProcCode || "" : "",
  });
  const page = (rows, q) => {
    const off = Number(q.Offset || 0);
    return ok(rows.slice(off, off + PAGE));
  };

  return function onRequest(rec) {
    const p = rec.path.replace(/^\/api\/v1/, "");
    const q = rec.query || {};
    const b = rec.body || {};
    const M = rec.method;
    let m;

    // ---- reference lists
    if (p === "/providers" && M === "GET") return page(o.provider, q);
    if ((m = p.match(/^\/providers\/(\d+)$/)) && M === "GET") {
      const pr = o.provider.find((x) => x.ProvNum === Number(m[1]));
      return pr ? ok(pr) : notFound("Provider");
    }
    // Auto Notes (templates, no patient data). POST like Open Dental 22.3+; no DELETE (#138).
    if (p === "/autonotes" && M === "GET") return page(o.autonote.filter((r) => !q.Category || String(r.Category) === String(q.Category)), q);
    if (p === "/autonotes" && M === "POST") {
      if (!b.AutoNoteName || !b.MainText) return bad("AutoNoteName and MainText are required.");
      const cat = Number(b.Category) || 0;
      if (cat && !o.definition.some((d) => d.DefNum === cat && d.Category === 41)) return bad("Category is not an Auto Note category.");
      const row = { AutoNoteNum: next("autonote", "AutoNoteNum"), AutoNoteName: String(b.AutoNoteName), MainText: String(b.MainText), Category: cat };
      o.autonote.push(row);
      return ok(row, 201);
    }
    // PUT like Open Dental (22.3+): change an existing prompt or Auto Note (#449).
    if ((m = p.match(/^\/autonotecontrols\/(\d+)$/)) && M === "PUT") {
      const r = o.autonotecontrol.find((x) => x.AutoNoteControlNum === Number(m[1]));
      if (!r) return notFound("AutoNoteControl");
      if (b.ControlType !== undefined && !["Text", "OneResponse", "MultiResponse"].includes(b.ControlType)) return bad("ControlType is invalid.");
      for (const k of ["Descript", "ControlType", "ControlLabel", "ControlOptions"]) if (b[k] !== undefined) r[k] = String(b[k]);
      return ok(r);
    }
    if ((m = p.match(/^\/autonotes\/(\d+)$/)) && M === "PUT") {
      const r = o.autonote.find((x) => x.AutoNoteNum === Number(m[1]));
      if (!r) return notFound("AutoNote");
      for (const k of ["AutoNoteName", "MainText"]) if (b[k] !== undefined) r[k] = String(b[k]);
      if (b.Category !== undefined) r.Category = Number(b.Category) || 0;
      return ok(r);
    }
    if (p === "/autonotecontrols" && M === "GET") return page(o.autonotecontrol, q);
    if (p === "/autonotecontrols" && M === "POST") {
      if (!b.Descript || !b.ControlLabel || !["Text", "OneResponse", "MultiResponse"].includes(b.ControlType)) return bad("Descript, ControlType and ControlLabel are required.");
      if (b.ControlType !== "Text" && !b.ControlOptions) return bad("ControlOptions is required.");
      const row = { AutoNoteControlNum: next("autonotecontrol", "AutoNoteControlNum"), Descript: String(b.Descript), ControlType: b.ControlType, ControlLabel: String(b.ControlLabel), ControlOptions: String(b.ControlOptions || "") };
      o.autonotecontrol.push(row);
      return ok(row, 201);
    }
    if ((m = p.match(/^\/providers\/(\d+)$/))) {
      const x = o.provider.find((r) => r.ProvNum === Number(m[1]));
      return x ? ok(x) : notFound("Provider");
    }
    if (p === "/operatories" && M === "GET") return page(o.operatory, q);
    if (p === "/definitions/DefCatOptions" && M === "GET")
      return ok([{ Category: 41, category: "AutoNoteCats", CanEditName: "true", EnableValue: "false", EnableColor: "false", CanHide: "true", IsValueDefNum: "false", DoShowNoColor: "false" }].filter((r) => !q.Category || String(r.Category) === String(q.Category)));
    if (p === "/definitions" && M === "POST") {
      // Only Auto Note folders here (#138); Open Dental takes "category" by name.
      if (b.category !== "AutoNoteCats" || !b.ItemName) return bad("category and ItemName are required.");
      const row = { DefNum: next("definition", "DefNum"), Category: 41, ItemName: String(b.ItemName), ItemValue: "", ItemOrder: o.definition.filter((d) => d.Category === 41).length, IsHidden: String(b.IsHidden || "false") };
      o.definition.push(row);
      return ok(row, 201);
    }
    if (p === "/definitions" && M === "GET") return page(o.definition.filter((d) => !q.Category || String(d.Category) === String(q.Category)), q);
    if (p === "/procedurecodes" && M === "GET") return page(o.procedurecode, q);
    if (p === "/laboratories" && M === "GET") return page(o.laboratory.map((l) => ({ ...l, IsHidden: tf(l.IsHidden) })), q);
    if ((m = p.match(/^\/laboratories\/(\d+)$/))) {
      const x = o.laboratory.find((r) => r.LaboratoryNum === Number(m[1]));
      return x ? ok(x) : notFound("Laboratory");
    }
    if (p === "/labturnarounds") return ok([]);
    if (p === "/carriers" && M === "GET") return page(o.carrier, q);

    // ---- patients
    if (p === "/patients" && M === "GET") {
      const l = String(q.LName || "").toLowerCase();
      const f = String(q.FName || "").toLowerCase();
      const rows = o.patient.filter((x) => (!l || x.LName.toLowerCase().startsWith(l)) && (!f || x.FName.toLowerCase().startsWith(f)) && (!q.PatStatus || PAT_STATUS[x.PatStatus] === q.PatStatus));
      return page(rows.map(patientOut), q);
    }
    if ((m = p.match(/^\/patients\/(\d+)$/)) && M === "GET") {
      const x = o.patient.find((r) => r.PatNum === Number(m[1]));
      return x ? ok(patientOut(x)) : notFound("Patient");
    }
    if ((m = p.match(/^\/chartmodules\/(\d+)\/(ProgNotes|PatientInfo)$/))) {
      const pat = Number(m[1]);
      if (m[2] === "PatientInfo") return ok([{ Field: "Allergies", Content: "None on file (fake)" }, { Field: "Medications", Content: "None on file (fake)" }]);
      const notes = o.procnote.filter((n) => n.PatNum === pat);
      return ok(
        o.procedurelog
          .filter((pl) => pl.PatNum === pat && [2, 3, 4].includes(pl.ProcStatus))
          .sort((a, c) => String(c.ProcDate).localeCompare(String(a.ProcDate)))
          .map((pl) => {
            const n = notes.filter((x) => x.ProcNum === pl.ProcNum).sort((a, c) => c.ProcNoteNum - a.ProcNoteNum)[0];
            return { ObjectType: "Procedure", ProcNum: pl.ProcNum, ProcDate: pl.ProcDate, ProcCode: (code(pl.CodeNum) || {}).ProcCode, Note: n ? n.Note : "", Signed: n && n.Signature ? "Signed" : "" };
          })
      );
    }

    // ---- insurance (issue #54): like Open Dental's API, coded values are words
    // ("Self", "ActiveCoverage", ...); the office keeps them as numbers, like the database.
    if (p === "/covcats" && M === "GET") return ok((o.covcat || []).map((c) => ({ ...c, DefaultPercent: -1, IsHidden: "false" })));
    if ((m = p.match(/^\/carriers\/(\d+)$/))) {
      const x = o.carrier.find((r) => r.CarrierNum === Number(m[1]));
      if (!x) return notFound("Carrier");
      if (M === "GET") return ok(x);
      if (M === "PUT") return put(x, b, CARRIER_FIELDS) || ok(x);
    }
    if (p === "/carriers" && M === "POST") {
      if (!String(b.CarrierName || "").trim()) return bad("CarrierName is required.");
      const x = { CarrierNum: next("carrier", "CarrierNum"), CarrierName: "", ElectID: "", Phone: "", Address: "", Address2: "", City: "", State: "", Zip: "" };
      const err = put(x, b, CARRIER_FIELDS);
      if (err) return err;
      o.carrier.push(x);
      return ok(x, 201);
    }
    if (p === "/insplans" && M === "GET") return page(o.insplan.filter((x) => !q.CarrierNum || String(x.CarrierNum) === q.CarrierNum).map(planOut), q);
    if ((m = p.match(/^\/insplans\/(\d+)$/))) {
      const x = o.insplan.find((r) => r.PlanNum === Number(m[1]));
      if (!x) return notFound("InsPlan");
      if (M === "GET") return ok(planOut(x));
      if (M === "PUT") {
        if (b.CarrierNum !== undefined && !o.carrier.some((c) => c.CarrierNum === Number(b.CarrierNum))) return bad("CarrierNum is invalid.");
        return put(x, b, PLAN_FIELDS) || ok(planOut(x));
      }
    }
    if (p === "/insplans" && M === "POST") {
      if (!o.carrier.some((c) => c.CarrierNum === Number(b.CarrierNum))) return bad("CarrierNum is required and must exist.");
      const x = { PlanNum: next("insplan", "PlanNum"), CarrierNum: Number(b.CarrierNum), GroupName: "", GroupNum: "", PlanNote: "", MonthRenew: 0, PlanType: "" };
      const err = put(x, b, PLAN_FIELDS);
      if (err) return err;
      o.insplan.push(x);
      return ok(planOut(x), 201);
    }
    if (p === "/inssubs" && M === "GET") return page(o.inssub.filter((x) => (!q.PlanNum || String(x.PlanNum) === q.PlanNum) && (!q.Subscriber || String(x.Subscriber) === q.Subscriber)), q);
    if ((m = p.match(/^\/inssubs\/(\d+)$/))) {
      const x = o.inssub.find((r) => r.InsSubNum === Number(m[1]));
      if (!x) return notFound("InsSub");
      if (M === "GET") return ok(x);
      if (M === "PUT") {
        if (b.PlanNum !== undefined && Number(b.PlanNum) !== x.PlanNum) return bad("PlanNum cannot be changed.");
        if (b.Subscriber !== undefined && !o.patient.some((pt) => pt.PatNum === Number(b.Subscriber))) return bad("Subscriber is invalid.");
        return put(x, b, SUB_FIELDS) || ok(x);
      }
    }
    if (p === "/inssubs" && M === "POST") {
      if (!o.insplan.some((r) => r.PlanNum === Number(b.PlanNum))) return bad("PlanNum is required and must exist.");
      if (!o.patient.some((pt) => pt.PatNum === Number(b.Subscriber))) return bad("Subscriber is required and must exist.");
      if (!String(b.SubscriberID || "").trim()) return bad("SubscriberID is required.");
      const x = { InsSubNum: next("inssub", "InsSubNum"), PlanNum: Number(b.PlanNum), Subscriber: Number(b.Subscriber), SubscriberID: "", DateEffective: "0001-01-01", DateTerm: "0001-01-01", BenefitNotes: "", SubscNote: "" };
      const err = put(x, b, SUB_FIELDS);
      if (err) return err;
      o.inssub.push(x);
      return ok(x, 201);
    }
    if (p === "/patplans" && M === "GET") return page(o.patplan.filter((x) => (!q.PatNum || String(x.PatNum) === q.PatNum) && (!q.InsSubNum || String(x.InsSubNum) === q.InsSubNum)).map(patplanOut), q);
    if ((m = p.match(/^\/patplans\/(\d+)$/)) && M === "PUT") {
      const x = o.patplan.find((r) => r.PatPlanNum === Number(m[1]));
      if (!x) return notFound("PatPlan");
      if (b.PatNum !== undefined) return bad("PatNum cannot be changed.");
      if (b.InsSubNum !== undefined && !o.inssub.some((r) => r.InsSubNum === Number(b.InsSubNum))) return bad("InsSubNum is invalid.");
      return put(x, b, PATPLAN_FIELDS) || ok(patplanOut(x));
    }
    if (p === "/patplans" && M === "POST") {
      if (!o.patient.some((pt) => pt.PatNum === Number(b.PatNum))) return notFound("Patient");
      if (!o.inssub.some((r) => r.InsSubNum === Number(b.InsSubNum))) return bad("InsSubNum is required and must exist.");
      const x = { PatPlanNum: next("patplan", "PatPlanNum"), PatNum: Number(b.PatNum), InsSubNum: Number(b.InsSubNum), Ordinal: 1, Relationship: 0, PatID: "" };
      const err = put(x, { ...b, PatNum: undefined }, PATPLAN_FIELDS);
      if (err) return err;
      o.patplan.push(x);
      return ok(patplanOut(x), 201);
    }
    if (p === "/benefits" && M === "GET") return page(o.benefit.filter((x) => (!q.PlanNum || String(x.PlanNum) === q.PlanNum) && (!q.PatPlanNum || String(x.PatPlanNum) === q.PatPlanNum)).map(benefitOut), q);
    if ((m = p.match(/^\/benefits\/(\d+)$/))) {
      const x = o.benefit.find((r) => r.BenefitNum === Number(m[1]));
      if (!x) return notFound("Benefit");
      if (M === "GET") return ok(benefitOut(x));
      if (M === "PUT") return put(x, b, BENEFIT_FIELDS) || ok(benefitOut(x));
    }
    if (p === "/benefits" && M === "POST") {
      const plan = Number(b.PlanNum || 0);
      const pp = Number(b.PatPlanNum || 0);
      if (!plan === !pp) return bad("PlanNum or PatPlanNum is required (one of them).");
      if (plan && !o.insplan.some((r) => r.PlanNum === plan)) return bad("PlanNum is invalid.");
      if (pp && !o.patplan.some((r) => r.PatPlanNum === pp)) return bad("PatPlanNum is invalid.");
      if (b.BenefitType === undefined || b.CoverageLevel === undefined) return bad("BenefitType and CoverageLevel are required.");
      const x = { BenefitNum: next("benefit", "BenefitNum"), PlanNum: plan, PatPlanNum: pp, CovCatNum: 0, BenefitType: 0, Percent: -1, MonetaryAmt: -1, TimePeriod: 0, QuantityQualifier: 0, Quantity: 0, CodeNum: 0, CodeGroupNum: 0, CoverageLevel: 0 };
      const err = put(x, b, BENEFIT_FIELDS);
      if (err) return err;
      o.benefit.push(x);
      return ok(benefitOut(x), 201);
    }

    // ---- appointments
    if (p === "/appointments" && M === "GET") {
      const rows = o.appointment.filter((a) => {
        const d = String(a.AptDateTime).slice(0, 10);
        return (
          (!q.PatNum || String(a.PatNum) === q.PatNum) &&
          (!q.date || d === q.date) &&
          (!q.dateStart || d >= q.dateStart) &&
          (!q.dateEnd || d <= q.dateEnd) &&
          (!q.AptStatus || APT_STATUS[a.AptStatus] === q.AptStatus) &&
          (!q.Op || String(a.Op) === q.Op)
        );
      });
      return page(rows.sort((a, c) => String(a.AptDateTime).localeCompare(String(c.AptDateTime))).map(aptOut), q);
    }
    if ((m = p.match(/^\/appointments\/(\d+)(?:\/(Note|Confirm|Break))?$/))) {
      const a = o.appointment.find((r) => r.AptNum === Number(m[1]));
      if (!a) return notFound("Appointment");
      if (M === "GET" && !m[2]) return ok(aptOut(a));
      if (M === "PUT" && m[2] === "Note") {
        a.Note = (a.Note ? a.Note + "\r\n" : "") + String(b.Note || "");
        return ok({ ok: true });
      }
      if (M === "PUT" && m[2] === "Confirm") {
        const d = o.definition.find((x) => x.Category === 2 && (x.ItemName === b.confirmVal || String(x.DefNum) === String(b.defNum)));
        if (d) a.Confirmed = d.DefNum;
        return ok({ ok: true });
      }
      if (M === "PUT" && m[2] === "Break") {
        a.AptStatus = b.sendToUnscheduledList === "true" ? 3 : 5;
        return ok({ ok: true });
      }
      if (M === "PUT" && !m[2]) {
        for (const k of ["AptDateTime", "Op", "ProvNum", "ProvHyg", "Pattern", "Note"]) if (b[k] !== undefined) a[k] = b[k];
        if (b.AptStatus) a.AptStatus = Number(Object.keys(APT_STATUS).find((k) => APT_STATUS[k] === b.AptStatus)) || a.AptStatus;
        return ok(aptOut(a));
      }
    }
    if (p === "/appointments" && M === "POST") {
      if (!o.patient.some((x) => x.PatNum === Number(b.PatNum))) return bad("PatNum is invalid.");
      const a = {
        AptNum: next("appointment", "AptNum"),
        PatNum: Number(b.PatNum),
        AptStatus: 1,
        AptDateTime: b.AptDateTime,
        Pattern: b.Pattern || "XXXXXXXXXXXX",
        ProvNum: Number(b.ProvNum) || 1,
        ProvHyg: Number(b.ProvHyg) || 0,
        Op: Number(b.Op) || 0,
        Confirmed: 21,
        IsHygiene: 0,
        IsNewPatient: 0,
        ProcDescript: "",
        Note: b.Note || "",
        ClinicNum: 0,
      };
      o.appointment.push(a);
      return ok(aptOut(a), 201);
    }
    if (p === "/appointments/Slots" || p === "/schedules") return ok([]);

    // ---- procedures
    if (p === "/procedurelogs" && M === "GET") {
      const rows = o.procedurelog.filter(
        (pl) => (!q.PatNum || String(pl.PatNum) === q.PatNum) && (!q.ProcStatus || PROC_STATUS[pl.ProcStatus] === q.ProcStatus) && (!q.AptNum || String(pl.AptNum) === q.AptNum)
      );
      return page(rows.map(procOut), q);
    }
    if (p === "/procedurelogs" && M === "POST") {
      if (!o.patient.some((x) => x.PatNum === Number(b.PatNum))) return bad("PatNum is invalid.");
      const c = codeByProc(b.procCode);
      if (!c) return bad(`procCode "${b.procCode}" was not found.`);
      const st = status(b.ProcStatus);
      if (!st) return bad("ProcStatus is invalid.");
      if (["Surf", "Arch", "Quad", "Sextant"].includes(c.TreatArea) && surfRule(c, b.Surf, b.ToothNum)) return bad(surfRule(c, b.Surf, b.ToothNum));
      const pl = {
        ProcNum: next("procedurelog", "ProcNum"),
        PatNum: Number(b.PatNum),
        AptNum: Number(b.AptNum) || 0,
        PlannedAptNum: 0,
        ProcDate: b.ProcDate || o.today,
        DateTP: o.today,
        ProcStatus: st,
        CodeNum: c.CodeNum,
        ProcFee: c.Fee,
        UnitQty: 1,
        BaseUnits: 0,
        ToothNum: b.ToothNum || "",
        Surf: surfOrder(b.Surf),
        ProvNum: Number(b.ProvNum) || 1,
        Priority: Number(b.Priority) || 0,
        ClinicNum: 0,
      };
      o.procedurelog.push(pl);
      return ok(procOut(pl), 201);
    }
    // Imaging documents (#147): the list (no FileName, like Open Dental; filePath instead) and one.
    if (p === "/documents" && M === "GET") {
      if (!q.PatNum) return bad("PatNum is required.");
      const pat = o.patient.find((x) => String(x.PatNum) === q.PatNum);
      const rows = o.document.filter((d) => String(d.PatNum) === q.PatNum).map((d) => {
        const cat = o.definition.find((x) => x.DefNum === d.DocCategory);
        const { FileName, ...rest } = d;
        return { ...rest, MountNum: 0, filePath: pat ? `\\\\DEMO\\OpenDentImages\\${pat.ImageFolder.charAt(0)}\\${pat.ImageFolder}\\${FileName}` : "", docCategory: cat ? cat.ItemName : "", Note: "" };
      });
      return page(rows, q);
    }
    if ((m = p.match(/^\/documents\/(\d+)$/)) && M === "GET") {
      const d = o.document.find((x) => x.DocNum === Number(m[1]));
      if (!d) return notFound("Document");
      const cat = o.definition.find((x) => x.DefNum === d.DocCategory);
      return ok({ ...d, docCategory: cat ? cat.ItemName : "" });
    }
    if ((m = p.match(/^\/fees\/(\d+)$/)) && M === "DELETE") {
      const i = o.fee.findIndex((f) => f.FeeNum === Number(m[1]));
      if (i < 0) return notFound("Fee");
      o.fee.splice(i, 1);
      return ok(null);
    }
    // Claims (#158): one claim, and PUT for the note and status (like Open Dental 21.4+).
    if ((m = p.match(/^\/claims\/(\d+)$/))) {
      const c = o.claim.find((x) => x.ClaimNum === Number(m[1]));
      if (!c) return notFound("Claim");
      if (M === "GET") return ok({ ClaimNote: "", ReasonUnderPaid: "", CorrectionType: "Original", OrigRefNum: "", ...c });
      if (M === "PUT") {
        if (b.ClaimStatus !== undefined && !["U", "H", "W", "S", "R"].includes(b.ClaimStatus)) return bad("ClaimStatus is invalid.");
        for (const k of ["ClaimNote", "ReasonUnderPaid", "ClaimStatus"]) if (b[k] !== undefined) c[k] = String(b[k]);
        return ok({ ClaimNote: "", ...c });
      }
    }
    if (p === "/fees" && M === "GET") return page(o.fee.filter((f) => (!q.FeeSched || String(f.FeeSched) === q.FeeSched) && (!q.CodeNum || String(f.CodeNum) === q.CodeNum)), q);
    if (p === "/claimprocs" && M === "GET") return page(o.claimproc.filter((c) => (!q.ProcNum || String(c.ProcNum) === q.ProcNum) && (!q.PatNum || String(c.PatNum) === q.PatNum)), q);
    if (p === "/adjustments" && M === "GET") return page(o.adjustment.filter((a) => !q.PatNum || String(a.PatNum) === q.PatNum), q);
    if (p === "/paysplits" && M === "GET") return page(o.paysplit.filter((x) => !q.PatNum || String(x.PatNum) === q.PatNum), q);
    if (p === "/preferences" && M === "GET") {
      const rows = Object.entries(o.prefs).map(([PrefName, ValueString], i) => ({ PrefNum: i + 1, PrefName, ValueString }));
      return page(rows.filter((r) => !q.PrefName || r.PrefName === q.PrefName), q);
    }
    if (p === "/procedurelogs/GroupNote" && M === "POST") {
      if (!o.patient.some((x) => x.PatNum === Number(b.PatNum))) return bad("PatNum is invalid.");
      const pl = { ProcNum: next("procedurelog", "ProcNum"), PatNum: Number(b.PatNum), AptNum: 0, PlannedAptNum: 0, ProcDate: o.today, DateTP: o.today, ProcStatus: 3, CodeNum: codeByProc("~GRP~").CodeNum, ProcFee: 0, UnitQty: 1, BaseUnits: 0, ToothNum: "", Surf: "", ProvNum: Number(b.ProvNum) || 1, Priority: 0, ClinicNum: 0 };
      o.procedurelog.push(pl);
      const attached = (Array.isArray(b.ProcNums) ? b.ProcNums : []).map(Number).filter((n) => o.procedurelog.some((r) => r.ProcNum === n && r.PatNum === pl.PatNum));
      for (const n of [...new Set(attached)]) o.procgroupitem.push({ ProcGroupItemNum: next("procgroupitem", "ProcGroupItemNum"), GroupNum: pl.ProcNum, ProcNum: n });
      // "Procedure Group Notes aggregate" (TDC has it on): the procedures' notes go into the group
      // note, and each procedure's own note is emptied.
      const moved = aggregateNotes(pl.ProcNum);
      if (o.prefs.ProcGroupNoteDoesAggregate === "1") {
        for (const n of [...new Set(attached)]) o.procnote.push({ ProcNoteNum: next("procnote", "ProcNoteNum"), PatNum: pl.PatNum, ProcNum: n, EntryDateTime: now(), UserNum: 0, Note: "", Signature: "", SigIsTopaz: 0 });
      }
      const note = moved ? `${moved}\r\n${String(b.Note || "")}` : String(b.Note || "");
      o.procnote.push({ ProcNoteNum: next("procnote", "ProcNoteNum"), PatNum: pl.PatNum, ProcNum: pl.ProcNum, EntryDateTime: now(), UserNum: 0, Note: note, Signature: "", SigIsTopaz: 0 });
      return ok({ ...procOut(pl), Note: note, isSigned: "false" }, 201);
    }
    // Group notes like Open Dental 25.2.38+: list them with isSigned, and PUT (Note, doAppendNote,
    // isSigned "true" signs as the program, "false" clears the signature).
    if (p === "/procedurelogs/GroupNotes" && M === "GET") {
      const grp = codeByProc("~GRP~").CodeNum;
      if (!q.PatNum) return bad("PatNum is required.");
      const rows = o.procedurelog
        .filter((pl) => pl.CodeNum === grp && String(pl.PatNum) === q.PatNum)
        .map((pl) => {
          const n = o.procnote.filter((x) => x.ProcNum === pl.ProcNum).sort((a, c) => c.ProcNoteNum - a.ProcNoteNum)[0] || {};
          const ProcNums = o.procgroupitem.filter((g) => g.GroupNum === pl.ProcNum).map((g) => g.ProcNum);
          return { PatNum: pl.PatNum, ProvNum: pl.ProvNum, ProcNum: pl.ProcNum, ProcNums, Note: n.Note || "", isSigned: tf(!!n.Signature) };
        });
      return page(rows, q);
    }
    if ((m = p.match(/^\/procedurelogs\/(\d+)\/GroupNote$/)) && M === "PUT") {
      const pl = o.procedurelog.find((r) => r.ProcNum === Number(m[1]));
      if (!pl || pl.CodeNum !== codeByProc("~GRP~").CodeNum) return bad("ProcNum is not a GroupNote procedure.");
      if (pl.PatNum !== Number(b.PatNum)) return bad("PatNum does not match the procedure.");
      if (typeof b.Note !== "string") return bad("Note is required.");
      const prev = o.procnote.filter((n) => n.ProcNum === pl.ProcNum).sort((a, c) => c.ProcNoteNum - a.ProcNoteNum)[0];
      let text = b.doAppendNote === "true" && prev ? `${prev.Note}\r\n${b.Note}` : b.Note;
      // Like TDC's Open Dental (live, 2026-12-14, dental-office-suite#5): with "aggregate" on, every
      // save puts the attached procedures' current notes in front of the text sent.
      const moved = aggregateNotes(pl.ProcNum);
      if (moved) text = `${moved}\r\n${text}`;
      const signed = b.isSigned === "true";
      const keep = b.isSigned === undefined && prev ? prev.Signature : "";
      const n = { ProcNoteNum: next("procnote", "ProcNoteNum"), PatNum: pl.PatNum, ProcNum: pl.ProcNum, EntryDateTime: now(), UserNum: 0, Note: text, Signature: signed ? `Digitally Signed by Demo Developer Date Signed: ${now()}` : keep, SigIsTopaz: 0 };
      o.procnote.push(n);
      return ok({ ...procOut(pl), Note: text, isSigned: tf(!!n.Signature) });
    }
    if ((m = p.match(/^\/procedurelogs\/(\d+)$/))) {
      const pl = o.procedurelog.find((r) => r.ProcNum === Number(m[1]));
      if (!pl) return notFound("Procedure");
      if (M === "GET") return ok(procOut(pl));
      if (M === "PUT") {
        // Like Open Dental: PUT takes Priority/Dx DefNums and ignores the POST-only text names.
        if (pl.ProcStatus === 2 && ["procCode", "CodeNum", "Surf", "ToothNum", "ToothRange"].some((k) => b[k] !== undefined)) {
          return bad("CodeNum, procCode, Discount, ToothNum, Surf, and ToothRange cannot be updated for completed procedures.");
        }
        if (b.ProcFee !== undefined) pl.ProcFee = Number(b.ProcFee);
        if (b.ProcStatus !== undefined) {
          const st = status(b.ProcStatus);
          if (!st) return bad("ProcStatus is invalid.");
          pl.ProcStatus = st;
        }
        if (b.procCode !== undefined) {
          const c = codeByProc(b.procCode);
          if (!c) return bad(`procCode "${b.procCode}" was not found.`);
          pl.CodeNum = c.CodeNum; // like Open Dental: the fee stays (live, 2026-12-14, #142)
        }
        if (b.Surf !== undefined && surfRule(code(pl.CodeNum), b.Surf, b.ToothNum ?? pl.ToothNum)) return bad(surfRule(code(pl.CodeNum), b.Surf, b.ToothNum ?? pl.ToothNum));
        for (const k of ["ProcDate", "ToothNum", "Surf"]) if (b[k] !== undefined) pl[k] = k === "Surf" ? surfOrder(b[k]) : b[k];
        for (const k of ["Priority", "ProvNum", "AptNum"]) if (b[k] !== undefined) pl[k] = Number(b[k]) || 0;
        return ok(procOut(pl));
      }
      if (M === "DELETE") {
        // Open Dental 23.1.11+: TP and completed, not tied to claims, payments or adjustments.
        if (![1, 2, 8].includes(pl.ProcStatus)) return bad("Only treatment-planned or completed procedures can be deleted.");
        if (o.claimproc.some((c) => c.ProcNum === pl.ProcNum && c.ClaimNum > 0)) return bad("Procedure is attached to a claim.");
        if (o.paysplit.some((x) => x.ProcNum === pl.ProcNum) || o.adjustment.some((a) => a.ProcNum === pl.ProcNum)) return bad("Procedure is attached to a payment or adjustment.");
        o.procedurelog.splice(o.procedurelog.indexOf(pl), 1);
        return ok({ ok: true });
      }
    }
    if (p === "/procnotes" && M === "GET") {
      return page(o.procnote.filter((n) => (!q.PatNum || String(n.PatNum) === q.PatNum) && (!q.ProcNum || String(n.ProcNum) === q.ProcNum)).map((n) => ({ ...n, isSigned: tf(!!n.Signature) })), q);
    }
    if (p === "/procnotes" && M === "POST") {
      const pl = o.procedurelog.find((r) => r.ProcNum === Number(b.ProcNum));
      if (!pl || pl.PatNum !== Number(b.PatNum)) return bad("ProcNum is invalid for this patient.");
      // Like Open Dental (dental-office-suite#5): a group note's note is written through
      // PUT /procedurelogs/{ProcNum}/GroupNote, never here.
      if (pl.CodeNum === codeByProc("~GRP~").CodeNum) return bad("Procedure is for a GroupNote procedure.");
      const prev = o.procnote.filter((n) => n.ProcNum === pl.ProcNum).sort((a, c) => c.ProcNoteNum - a.ProcNoteNum)[0];
      const text = b.doAppendNote === "true" && prev ? `${prev.Note}\r\n${b.Note}` : String(b.Note || "");
      // Like Open Dental's API: isSigned "true" signs as the program (the API developer).
      const signed = b.isSigned === "true";
      const n = { ProcNoteNum: next("procnote", "ProcNoteNum"), PatNum: pl.PatNum, ProcNum: pl.ProcNum, EntryDateTime: now(), UserNum: 0, Note: text, Signature: signed ? `Digitally Signed by Demo Developer Date Signed: ${now()}` : "", SigIsTopaz: 0 };
      o.procnote.push(n);
      return ok({ ...n, isSigned: tf(signed) }, 201);
    }

    // ---- treatment plans
    if (p === "/treatplans" && M === "GET") return page(o.treatplan.filter((t) => !q.PatNum || String(t.PatNum) === q.PatNum), q);
    if (p === "/treatplans" && M === "POST") {
      const t = { TreatPlanNum: next("treatplan", "TreatPlanNum") || 1, PatNum: Number(b.PatNum), Heading: b.Heading || "", Note: b.Note || "", TPStatus: "Inactive", DateTP: o.today };
      o.treatplan.push(t);
      return ok(t, 201);
    }
    if (p === "/treatplans/Saved" && M === "POST") {
      // Like Open Dental: a fixed copy (proctp rows) of an Active or Inactive plan's procedures.
      const src = o.treatplan.find((r) => r.TreatPlanNum === Number(b.TreatPlanNum));
      if (!src) return notFound("TreatPlan");
      if (src.TPStatus === "Saved") return bad("TreatPlanNum must be an Active or Inactive plan.");
      const t = { TreatPlanNum: next("treatplan", "TreatPlanNum") || 1, PatNum: src.PatNum, Heading: b.Heading || src.Heading, Note: src.Note || "", TPStatus: "Saved", DateTP: o.today, Signature: "" };
      o.treatplan.push(t);
      o.proctp = o.proctp || [];
      let order = 0;
      for (const at of o.treatplanattach.filter((r) => r.TreatPlanNum === src.TreatPlanNum)) {
        const pl = o.procedurelog.find((r) => r.ProcNum === at.ProcNum);
        if (!pl) continue;
        const c = o.procedurecode.find((r) => r.CodeNum === pl.CodeNum) || {};
        o.proctp.push({ ProcTPNum: next("proctp", "ProcTPNum") || 1, TreatPlanNum: t.TreatPlanNum, PatNum: t.PatNum, ProcNumOrig: pl.ProcNum, ItemOrder: order++, Priority: at.Priority || pl.Priority || 0, ToothNumTP: pl.ToothNum || "", Surf: pl.Surf || "", ProcCode: c.ProcCode || "", Descript: c.Descript || "", FeeAmt: pl.ProcFee || 0, Dx: pl.Dx || 0 });
      }
      return ok(t, 201);
    }
    if (p === "/proctps" && M === "GET") return page((o.proctp || []).filter((t) => (!q.TreatPlanNum || String(t.TreatPlanNum) === q.TreatPlanNum) && (!q.PatNum || String(t.PatNum) === q.PatNum)), q);
    if ((m = p.match(/^\/treatplans\/(\d+)$/)) && M === "DELETE") {
      const t = o.treatplan.find((r) => r.TreatPlanNum === Number(m[1]));
      if (!t) return notFound("TreatPlan");
      o.treatplan.splice(o.treatplan.indexOf(t), 1);
      o.treatplanattach = o.treatplanattach.filter((r) => r.TreatPlanNum !== t.TreatPlanNum);
      if (t.TPStatus === "Saved") o.proctp = (o.proctp || []).filter((r) => r.TreatPlanNum !== t.TreatPlanNum);
      return ok({ ok: true });
    }
    if ((m = p.match(/^\/treatplans\/(\d+)$/)) && M === "PUT") {
      const t = o.treatplan.find((r) => r.TreatPlanNum === Number(m[1]));
      if (!t) return notFound("TreatPlan");
      for (const k of ["Heading", "Note"]) if (b[k] !== undefined) t[k] = b[k];
      return ok(t);
    }
    if (p === "/treatplanattaches" && M === "GET") return page(o.treatplanattach.filter((t) => !q.TreatPlanNum || String(t.TreatPlanNum) === q.TreatPlanNum), q);
    if (p === "/treatplanattaches" && M === "POST") {
      const t = { TreatPlanAttachNum: next("treatplanattach", "TreatPlanAttachNum") || 1, TreatPlanNum: Number(b.TreatPlanNum), ProcNum: Number(b.ProcNum), Priority: Number(b.Priority) || 0 };
      o.treatplanattach.push(t);
      return ok(t, 201);
    }
    if ((m = p.match(/^\/treatplanattaches\/(\d+)$/)) && M === "PUT") {
      const t = o.treatplanattach.find((r) => r.TreatPlanAttachNum === Number(m[1]));
      if (!t) return notFound("TreatPlanAttach");
      if (b.Priority !== undefined) t.Priority = Number(b.Priority) || 0;
      return ok(t);
    }

    // ---- patient notes (the Chart's Treatment Notes box)
    if ((m = p.match(/^\/patientnotes\/(\d+)$/))) {
      const pat = Number(m[1]);
      if (!o.patient.some((x) => x.PatNum === pat)) return notFound("PatientNote");
      const pn = (o.patientnote[pat] = o.patientnote[pat] || { PatNum: pat, FamFinancial: "", Medical: "", Service: "", MedicalComp: "", Treatment: "", ICEName: "", ICEPhone: "", SecDateTEntry: "", SecDateTEdit: "" });
      if (M === "GET") return ok(pn);
      if (M === "PUT") {
        for (const k of ["Treatment", "Medical", "Service", "MedicalComp", "ICEName", "ICEPhone"]) if (b[k] !== undefined) pn[k] = String(b[k]);
        pn.SecDateTEdit = new Date().toISOString().slice(0, 19).replace("T", " ");
        return ok(pn);
      }
    }

    // ---- tooth chart
    if (p === "/toothinitials" && M === "GET") return page(o.toothinitial.filter((t) => !q.PatNum || String(t.PatNum) === q.PatNum), q);
    if (p === "/toothinitials" && M === "POST") {
      const t = { ToothInitialNum: next("toothinitial", "ToothInitialNum") || 1, PatNum: Number(b.PatNum), ToothNum: String(b.ToothNum), InitialType: b.InitialType };
      o.toothinitial.push(t);
      return ok(t, 201);
    }
    if ((m = p.match(/^\/toothinitials\/(\d+)$/)) && M === "DELETE") {
      o.toothinitial = o.toothinitial.filter((t) => t.ToothInitialNum !== Number(m[1]));
      return ok({ ok: true });
    }

    // ---- medications (Lists > Medications) and patients' medication entries
    if (p === "/medications" && M === "GET") return page(o.medication, q);
    if (p === "/medications" && M === "POST") {
      if (!b.MedName) return bad("MedName is required.");
      const num = next("medication", "MedicationNum") || 1;
      const med = { MedicationNum: num, MedName: String(b.MedName), GenericNum: Number(b.GenericNum) || num, Notes: b.Notes || "", RxCui: 0, IsHidden: "false" };
      o.medication.push(med);
      return ok(med, 201);
    }
    if ((m = p.match(/^\/medications\/(\d+)$/))) {
      const med = o.medication.find((r) => r.MedicationNum === Number(m[1]));
      if (!med) return notFound("Medication");
      if (M === "GET") return ok(med);
      if (M === "PUT") {
        if (b.IsHidden !== undefined) med.IsHidden = String(b.IsHidden);
        if (b.Notes !== undefined && med.GenericNum === med.MedicationNum) med.Notes = String(b.Notes);
        return ok(med);
      }
    }
    if (p === "/medicationpats" && M === "GET") return page(o.medicationpat.filter((r) => !q.PatNum || String(r.PatNum) === q.PatNum), q);
    if (p === "/medicationpats" && M === "POST") {
      if (!o.medication.some((r) => r.MedicationNum === Number(b.MedicationNum))) return notFound("Medication");
      const mp = { MedicationPatNum: next("medicationpat", "MedicationPatNum") || 1, PatNote: "", DateStart: "0001-01-01", DateStop: "0001-01-01", ProvNum: 0, ...b, PatNum: Number(b.PatNum), MedicationNum: Number(b.MedicationNum) };
      o.medicationpat.push(mp);
      return ok(mp, 201);
    }
    if ((m = p.match(/^\/medicationpats\/(\d+)$/))) {
      const mp = o.medicationpat.find((r) => r.MedicationPatNum === Number(m[1]));
      if (!mp) return notFound("MedicationPat");
      if (M === "GET") return ok(mp);
      if (M === "PUT") {
        for (const k of ["PatNote", "DateStart", "DateStop", "ProvNum"]) if (b[k] !== undefined) mp[k] = b[k];
        return ok(mp);
      }
      if (M === "DELETE") {
        o.medicationpat = o.medicationpat.filter((r) => r !== mp);
        return ok({ ok: true });
      }
    }

    // ---- lab cases
    if (p === "/labcases" && M === "GET") return page(o.labcase.filter((l) => !q.PatNum || String(l.PatNum) === q.PatNum), q);
    if ((m = p.match(/^\/labcases\/(\d+)$/))) {
      const l = o.labcase.find((r) => r.LabCaseNum === Number(m[1]));
      if (!l) return notFound("LabCase");
      if (M === "GET") return ok(l);
      if (M === "PUT") {
        for (const k of ["DateTimeSent", "DateTimeRecd", "DateTimeChecked", "DateTimeDue", "Instructions", "AptNum"]) if (b[k] !== undefined) l[k] = b[k];
        return ok(l);
      }
    }
    if (p === "/labcases" && M === "POST") {
      const l = { LabCaseNum: next("labcase", "LabCaseNum"), DateTimeCreated: now(), DateTimeSent: "0001-01-01 00:00:00", DateTimeRecd: "0001-01-01 00:00:00", DateTimeChecked: "0001-01-01 00:00:00", AptNum: 0, PlannedAptNum: 0, ...b };
      o.labcase.push(l);
      return ok(l, 201);
    }

    // ---- commlogs
    if (p === "/commlogs" && M === "GET") return page(o.commlog.filter((c) => !q.PatNum || String(c.PatNum) === q.PatNum), q);
    // Open Dental's own Insurance Verification (issue #56): PUT sets the date for one patplan
    // (PatientEnrollment) or plan (InsuranceBenefit), adding the row when there is none.
    if (p === "/insverifies" && M === "PUT") {
      const type = { InsuranceBenefit: 1, PatientEnrollment: 2 }[b.VerifyType];
      if (!type) return bad('VerifyType must be "PatientEnrollment" or "InsuranceBenefit".');
      const key = Number(b.FKey);
      const exists = type === 2 ? o.patplan.some((r) => r.PatPlanNum === key) : o.insplan.some((r) => r.PlanNum === key);
      if (!exists) return bad(type === 2 ? "FKey must be a valid PatPlanNum." : "FKey must be a valid PlanNum.");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.DateLastVerified || ""))) return bad("DateLastVerified must be yyyy-MM-dd.");
      o.insverify = o.insverify || [];
      let v = o.insverify.find((x) => x.VerifyType === type && x.FKey === key);
      if (!v) {
        v = { InsVerifyNum: next("insverify", "InsVerifyNum"), VerifyType: type, FKey: key, DateLastAssigned: "0001-01-01", Note: "" };
        o.insverify.push(v);
      }
      v.DateLastVerified = String(b.DateLastVerified);
      return ok({});
    }
    if (p === "/commlogs" && M === "POST") {
      const c = { CommlogNum: next("commlog", "CommlogNum") || 1, CommDateTime: now(), ...b };
      o.commlog.push(c);
      return ok(c, 201);
    }

    // The demo never answers SQL directly: reports come from the fake report engine.
    if (p === "/queries/ShortQuery") return { status: 400, body: { message: "The demo Open Dental has no database. Use a built-in report." } };
    return { status: 404, body: { message: `The demo Open Dental doesn't know ${M} ${p}` } };
  };
}

module.exports = { createFakeApi, PROC_STATUS, APT_STATUS };
