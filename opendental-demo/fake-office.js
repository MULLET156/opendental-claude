"use strict";
/**
 * A made-up dental office for the demo gateway and tests. Everything here is
 * fake: invented names, 555-01xx phone numbers, example.com emails. It never
 * contains real patient data.
 *
 * Tables are shaped like Open Dental's database (patient, appointment,
 * procedurelog, benefit, claimproc ...) so the fake report engine can mirror
 * the real report SQL. Dates are relative to "today", so the demo always has a
 * schedule for today, overdue x-rays, benefits used this year, and so on.
 *
 *   const office = buildOffice({ today: "2026-11-16", seed: 7 });
 */

// ------------------------------------------------------------------ helpers

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addDays(iso, n) {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function addMonths(iso, n) {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}

const weekday = (iso) => new Date(iso + "T12:00:00Z").getUTCDay(); // 0 Sunday
const MIN_DATE = "0001-01-01";
const MIN_DATETIME = "0001-01-01 00:00:00";

// ------------------------------------------------------------------ reference data

const FIRST = ["Avery", "Blake", "Casey", "Dana", "Emery", "Finley", "Gray", "Harper", "Indy", "Jules", "Kendall", "Logan", "Morgan", "Noel", "Oakley", "Parker", "Quinn", "Riley", "Sage", "Tatum", "Umber", "Vale", "Wren", "Yael"];
const LAST = ["Applewood", "Brightwater", "Cedarfield", "Dunmore", "Elmsworth", "Fernhill", "Glenrock", "Hollowell", "Ivywood", "Juniper", "Kestrel", "Larkspur", "Maplecrest", "Northbrook", "Oakhurst", "Pinecroft", "Quarry", "Ravensdale", "Stillwater", "Thornbury", "Underhill", "Violetta", "Willowby", "Yarrow"];

// Procedure default notes (Open Dental's procedurecode.DefaultNote), for Voice Charting.
const DEFAULT_NOTES = {
  D0120: "Periodic exam. Findings: ___. Recommendations: ___.",
  D0150: "Comprehensive exam. Chief complaint: ___. Findings: ___. Treatment discussed: ___.",
  D1110: "Adult prophy. Calculus: light / moderate / heavy. Bleeding: ___. Home care: ___.",
  D1120: "Child prophy. Fluoride: yes / no. Home care: ___.",
  D2391: "Composite #___ ___. Shade ___. Anesthetic: ___. Etch, bond, cured. Occlusion checked.",
  D2392: "Composite #___ ___. Shade ___. Anesthetic: ___. Etch, bond, cured. Contacts and occlusion checked.",
  D2393: "Composite #___ ___. Shade ___. Anesthetic: ___. Etch, bond, cured. Contacts and occlusion checked.",
  D2740: "Crown #___. Shade ___. Material: ___. Anesthetic: ___. Margins and occlusion checked. Cemented with ___.",
  D2950: "Buildup #___. Material: ___. Anesthetic: ___.",
  D7140: "Extraction #___. Anesthetic: ___. Post-op instructions given.",
};

const CODES = [
  // [ProcCode, Descript, Fee, TreatArea]
  ["D0120", "periodic oral evaluation", 65, "Mouth"],
  ["D0140", "limited oral evaluation - problem focused", 90, "Mouth"],
  ["D0150", "comprehensive oral evaluation", 120, "Mouth"],
  ["D0180", "comprehensive periodontal evaluation", 110, "Mouth"],
  ["D0210", "intraoral - comprehensive series of radiographic images", 160, "Mouth"],
  ["D0220", "intraoral - periapical first radiographic image", 35, "Tooth"],
  ["D0230", "intraoral - periapical each additional radiographic image", 30, "Tooth"],
  ["D0272", "bitewings - two radiographic images", 55, "Mouth"],
  ["D0274", "bitewings - four radiographic images", 75, "Mouth"],
  ["D0330", "panoramic radiographic image", 140, "Mouth"],
  ["D1110", "prophylaxis - adult", 115, "Mouth"],
  ["D1120", "prophylaxis - child", 85, "Mouth"],
  ["D1206", "topical application of fluoride varnish", 45, "Mouth"],
  ["D1351", "sealant - per tooth", 60, "Tooth"],
  ["D2140", "amalgam - one surface, primary or permanent", 150, "Surf"],
  ["D2391", "resin-based composite - one surface, posterior", 190, "Surf"],
  ["D2392", "resin-based composite - two surfaces, posterior", 240, "Surf"],
  ["D2393", "resin-based composite - three surfaces, posterior", 290, "Surf"],
  ["D2740", "crown - porcelain/ceramic", 1350, "Tooth"],
  ["D2750", "crown - porcelain fused to high noble metal", 1250, "Tooth"],
  ["D2950", "core buildup, including any pins when required", 320, "Tooth"],
  ["D3310", "endodontic therapy, anterior tooth", 950, "Tooth"],
  ["D3330", "endodontic therapy, molar tooth", 1300, "Tooth"],
  ["D4341", "periodontal scaling and root planing - four or more teeth per quadrant", 280, "Quad"],
  ["D4910", "periodontal maintenance", 155, "Mouth"],
  ["D2330", "resin-based composite - one surface, anterior", 170, "Surf"],
  ["D5225", "maxillary partial denture - flexible base", 1900, "Arch"],
  ["D5110", "complete denture - maxillary", 2100, "Arch"],
  ["N9001", "demo code charted by sextant (invented)", 50, "Sextant"],
  ["D6010", "surgical placement of implant body: endosteal implant", 2400, "Tooth"],
  ["D6057", "custom fabricated abutment - includes placement", 600, "Tooth"],
  ["D6058", "abutment supported porcelain/ceramic crown", 1400, "Tooth"],
  ["D7140", "extraction, erupted tooth or exposed root", 210, "Tooth"],
  ["D7210", "extraction, erupted tooth requiring removal of bone", 380, "Tooth"],
  ["D9944", "occlusal guard - hard appliance, full arch", 450, "Mouth"],
  ["~GRP~", "Group Note", 0, "Mouth"],
];

// Treatment that gets planned: [code, needs tooth, surfaces]
const PLANNED = [
  ["D2740", true, ""],
  ["D2740", true, ""],
  ["D2950", true, ""],
  ["D2391", true, "O"],
  ["D2392", true, "MO"],
  ["D2393", true, "MOD"],
  ["D3330", true, ""],
  ["D6010", true, ""],
  ["D6058", true, ""],
  ["D7210", true, ""],
  ["D4341", false, ""],
  ["D9944", false, ""],
];
const POSTERIOR = ["2", "3", "4", "5", "12", "13", "14", "15", "18", "19", "20", "21", "28", "29", "30", "31"];

// ------------------------------------------------------------------ builder

function buildOffice({ today = localToday(), seed = 7 } = {}) {
  const rnd = mulberry32(seed);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const chance = (p) => rnd() < p;
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));

  const o = {
    today,
    fake: true,
    provider: [
      { ProvNum: 1, Abbr: "DDS1", FName: "Avery", LName: "Demo", Suffix: "DDS", IsSecondary: 0, IsHidden: 0, HourlyProdGoalAmt: 650, ItemOrder: 0 },
      { ProvNum: 2, Abbr: "HYG1", FName: "Blake", LName: "Sample", Suffix: "RDH", IsSecondary: 1, IsHidden: 0, HourlyProdGoalAmt: 175, ItemOrder: 1 },
      { ProvNum: 3, Abbr: "HYG2", FName: "Casey", LName: "Example", Suffix: "RDH", IsSecondary: 1, IsHidden: 0, HourlyProdGoalAmt: 160, ItemOrder: 2 },
    ],
    operatory: [
      { OperatoryNum: 1, OpName: "Op 1", Abbrev: "Op1", ItemOrder: 0, ProvDentist: 1, ProvHygienist: 0, IsHygiene: 0, ClinicNum: 0, IsHidden: 0 },
      { OperatoryNum: 2, OpName: "Op 2", Abbrev: "Op2", ItemOrder: 1, ProvDentist: 1, ProvHygienist: 0, IsHygiene: 0, ClinicNum: 0, IsHidden: 0 },
      { OperatoryNum: 3, OpName: "Hyg 1", Abbrev: "H1", ItemOrder: 2, ProvDentist: 1, ProvHygienist: 2, IsHygiene: 1, ClinicNum: 0, IsHidden: 0 },
      { OperatoryNum: 4, OpName: "Hyg 2", Abbrev: "H2", ItemOrder: 3, ProvDentist: 1, ProvHygienist: 3, IsHygiene: 1, ClinicNum: 0, IsHidden: 0 },
    ],
    definition: [
      // Category 2: appointment confirmation; 20: treatment plan priorities
      // Category 27: commlog types
      { DefNum: 485, Category: 25, ItemName: "PRODUCTION", ItemOrder: 0 }, // blockout types (#75), as at TDC
      { DefNum: 494, Category: 25, ItemName: "FILLS/EXT", ItemOrder: 1 },
      { DefNum: 258, Category: 25, ItemName: "LUNCH", ItemOrder: 2 },
      { DefNum: 224, Category: 27, ItemName: "ApptRelated", ItemOrder: 0 },
      { DefNum: 225, Category: 27, ItemName: "Insurance", ItemOrder: 1 },
      { DefNum: 226, Category: 27, ItemName: "Financial", ItemOrder: 2 },
      { DefNum: 228, Category: 27, ItemName: "Misc", ItemOrder: 3 },
      { DefNum: 21, Category: 2, ItemName: "Unconfirmed", ItemOrder: 0 },
      { DefNum: 22, Category: 2, ItemName: "Confirmed", ItemOrder: 1 },
      { DefNum: 23, Category: 2, ItemName: "Texted", ItemOrder: 2 },
      { DefNum: 501, Category: 20, ItemName: "1", ItemOrder: 0 },
      { DefNum: 502, Category: 20, ItemName: "2", ItemOrder: 1 },
      { DefNum: 503, Category: 20, ItemName: "3", ItemOrder: 2 },
      { DefNum: 504, Category: 20, ItemName: "Urgent", ItemOrder: 3 },
      // Category 26: procedure button categories (dental-office-suite#6); one hidden
      { DefNum: 2601, Category: 26, ItemName: "Restorative", ItemOrder: 0, IsHidden: 0 },
      { DefNum: 2602, Category: 26, ItemName: "Implants", ItemOrder: 1, IsHidden: 0 },
      { DefNum: 2603, Category: 26, ItemName: "Old buttons", ItemOrder: 2, IsHidden: 1 },
    ],
    // Procedure buttons, as in Open Dental's Chart module (invented, like TDC's kind).
    procbutton: [
      { ProcButtonNum: 1, Description: "+ Crown + buildup", ItemOrder: 0, Category: 2601 },
      { ProcButtonNum: 2, Description: "Composite", ItemOrder: 1, Category: 2601 },
      { ProcButtonNum: 3, Description: "+ Implant", ItemOrder: 0, Category: 2602 },
      { ProcButtonNum: 4, Description: "Amalgam", ItemOrder: 0, Category: 2603 },
    ],
    procbuttonitem: [
      { ProcButtonItemNum: 1, ProcButtonNum: 1, CodeNum: "D2740", AutoCodeNum: 0, ItemOrder: 0 },
      { ProcButtonItemNum: 2, ProcButtonNum: 1, CodeNum: "D2950", AutoCodeNum: 0, ItemOrder: 1 },
      { ProcButtonItemNum: 3, ProcButtonNum: 2, CodeNum: 0, AutoCodeNum: 1, ItemOrder: 0 },
      { ProcButtonItemNum: 4, ProcButtonNum: 3, CodeNum: "D6010", AutoCodeNum: 0, ItemOrder: 0 },
      { ProcButtonItemNum: 5, ProcButtonNum: 4, CodeNum: "D2391", AutoCodeNum: 0, ItemOrder: 0 },
    ],
    autocode: [{ AutoCodeNum: 1, Description: "Composite", IsHidden: 0 }],
    autocodeitem: [
      { AutoCodeItemNum: 1, AutoCodeNum: 1, CodeNum: "D2391" },
      { AutoCodeItemNum: 2, AutoCodeNum: 1, CodeNum: "D2392" },
    ],
    procedurecode: CODES.map(([ProcCode, Descript, Fee, TreatArea], i) => ({ CodeNum: i + 1, ProcCode, Descript, AbbrDesc: ProcCode, Fee, TreatArea, IsHygiene: /^D(01|02|03|1|49)/.test(ProcCode) ? 1 : 0, DefaultNote: DEFAULT_NOTES[ProcCode] || "" })),
    patient: [],
    appointment: [],
    procedurelog: [],
    procnote: [],
    carrier: [
      { CarrierNum: 1, CarrierName: "Example Dental PPO" },
      { CarrierNum: 2, CarrierName: "Sample Mutual Dental" },
      { CarrierNum: 3, CarrierName: "Demo Benefit Co" },
      { CarrierNum: 4, CarrierName: "Test Union Dental" },
    ],
    insplan: [
      { PlanNum: 1, CarrierNum: 1, GroupName: "Coastal Schools", GroupNum: "FAKE-100", MonthRenew: 0, PlanType: "" },
      { PlanNum: 2, CarrierNum: 2, GroupName: "Riverside Mill", GroupNum: "FAKE-200", MonthRenew: 0, PlanType: "" },
      { PlanNum: 3, CarrierNum: 3, GroupName: "County Workers", GroupNum: "FAKE-300", MonthRenew: 7, PlanType: "" },
      { PlanNum: 4, CarrierNum: 4, GroupName: "Harbor Union", GroupNum: "FAKE-400", MonthRenew: 0, PlanType: "" },
      { PlanNum: 5, CarrierNum: 1, GroupName: "Individual", GroupNum: "FAKE-500", MonthRenew: 0, PlanType: "" },
    ],
    inssub: [],
    patplan: [],
    benefit: [],
    claimproc: [],
    codegroup: [],
    laboratory: [
      { LaboratoryNum: 1, Description: "In-house CEREC", IsHidden: 0 },
      { LaboratoryNum: 2, Description: "Demo Dental Lab", IsHidden: 0 },
    ],
    labcase: [],
    treatplan: [],
    treatplanattach: [],
    proctp: [],
    toothinitial: [],
    // Medication list: generics name themselves "Generic (Brand)" and link to themselves;
    // brands link to their generic. Invented, like everything in the demo.
    medication: [
      { MedicationNum: 1, MedName: "Atorvastatin (Lipitor)", GenericNum: 1, Notes: "Statin", RxCui: 0, IsHidden: "false" },
      { MedicationNum: 2, MedName: "Lipitor (Atorvastatin)", GenericNum: 1, Notes: "", RxCui: 0, IsHidden: "false" },
      { MedicationNum: 3, MedName: "Amoxicillin (Amoxil)", GenericNum: 3, Notes: "Antibiotic", RxCui: 0, IsHidden: "false" },
      { MedicationNum: 4, MedName: "Aspirin", GenericNum: 4, Notes: "", RxCui: 0, IsHidden: "false" },
    ],
    medicationpat: [],
    patientnote: {}, // PatNum -> { Treatment, ... }; empty unless written
    commlog: [],
  };
  // Procedure buttons name codes above; store CodeNums like Open Dental.
  const codeNum = (c) => (typeof c === "string" ? o.procedurecode.find((x) => x.ProcCode === c).CodeNum : c);
  for (const x of [...o.procbuttonitem, ...o.autocodeitem]) x.CodeNum = codeNum(x.CodeNum);

  const code = (c) => o.procedurecode.find((x) => x.ProcCode === c);
  const n = { pat: 1001, apt: 5001, proc: 20001, note: 30001, claimproc: 40001, benefit: 60001, sub: 70001, patplan: 80001, lab: 90001 };

  // ---------------------------------------------------------------- benefits
  // Annual maximums and frequency limits. Benefit enums: BenefitType 5 = limitation;
  // QuantityQualifier 1 services, 4 years, 5 months; TimePeriod 1 service yr, 2 calendar yr, 3 lifetime, 5 last 12 months.
  const benefit = (PlanNum, b) =>
    o.benefit.push({ BenefitNum: n.benefit++, PlanNum, PatPlanNum: 0, CovCatNum: 0, BenefitType: 5, Percent: -1, MonetaryAmt: -1, TimePeriod: 0, QuantityQualifier: 0, Quantity: 0, CodeNum: 0, CodeGroupNum: 0, CoverageLevel: 1, ...b });
  const freq = (PlanNum, proc, Quantity, QuantityQualifier, TimePeriod = 0) => benefit(PlanNum, { CodeNum: code(proc).CodeNum, Quantity, QuantityQualifier, TimePeriod });
  const max = (PlanNum, MonetaryAmt, TimePeriod) => benefit(PlanNum, { MonetaryAmt, TimePeriod });
  max(1, 1500, 2);
  freq(1, "D0274", 12, 5); // BWX 1 per 12 months
  freq(1, "D0210", 5, 4); // FMX 1 per 5 years
  freq(1, "D0330", 5, 4); // pano 1 per 5 years
  max(2, 1000, 2);
  freq(2, "D0274", 1, 1, 2); // BWX 1 per calendar year
  freq(2, "D0210", 3, 4);
  freq(2, "D0330", 3, 4);
  max(3, 2000, 1); // benefit year starts in July
  freq(3, "D0274", 2, 1, 1); // BWX 2 per benefit year
  freq(3, "D0210", 60, 5); // 1 per 60 months
  freq(3, "D0330", 60, 5);
  max(4, 1250, 2);
  freq(4, "D0274", 1, 1, 5); // BWX 1 in the last 12 months
  freq(4, "D0210", 1, 1, 3); // FMX 1 per lifetime
  max(5, 1000, 2); // no frequency limits on file

  // ---------------------------------------------------------------- helpers
  const proc = (p) => {
    const c = code(p.code);
    const row = {
      ProcNum: n.proc++,
      PatNum: p.PatNum,
      AptNum: p.AptNum || 0,
      PlannedAptNum: p.PlannedAptNum || 0,
      ProcDate: p.ProcDate,
      DateTP: p.DateTP || p.ProcDate,
      ProcStatus: p.ProcStatus,
      CodeNum: c.CodeNum,
      ProcFee: c.Fee,
      UnitQty: 1,
      BaseUnits: 0,
      ToothNum: p.ToothNum || "",
      Surf: p.Surf || "",
      ProvNum: p.ProvNum || 1,
      Priority: p.Priority || 0,
      ClinicNum: 0,
    };
    o.procedurelog.push(row);
    return row;
  };
  // When the appointment was made (#77, #80), without new random draws: most hygiene visits
  // were booked at the visit 6 months before; one in four, and other work, 1-6 weeks ahead.
  const made = (a) => {
    const d = a.AptDateTime.slice(0, 10);
    const back = a.IsHygiene && n.apt % 4 !== 0 ? 182 : 7 + (n.apt % 36);
    const m = addDays(d, -back);
    return m > today ? today : m;
  };
  const appt = (a) => {
    const row = {
      AptNum: n.apt++,
      PatNum: a.PatNum,
      AptStatus: a.AptStatus,
      AptDateTime: a.AptDateTime,
      Pattern: "X".repeat(a.minutes / 5),
      ProvNum: a.ProvNum || 1,
      ProvHyg: a.ProvHyg || 0,
      Op: a.Op,
      Confirmed: a.Confirmed || 21,
      IsHygiene: a.IsHygiene ? 1 : 0,
      IsNewPatient: a.IsNewPatient ? 1 : 0,
      SecDateTEntry: `${made(a)} 10:00:00`,
      ProcDescript: "",
      Note: "",
      ClinicNum: 0,
    };
    o.appointment.push(row);
    return row;
  };
  const describe = (a) => {
    a.ProcDescript = o.procedurelog
      .filter((p) => p.AptNum === a.AptNum)
      .map((p) => o.procedurecode.find((c) => c.CodeNum === p.CodeNum).ProcCode)
      .join(", ");
  };
  const at = (date, mins) => `${date} ${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}:00`;

  // ---------------------------------------------------------------- patients
  const pats = [];
  for (let i = 0; i < 48; i++) {
    const PatNum = n.pat++;
    const LName = LAST[i % LAST.length];
    const FName = FIRST[(i * 7 + 3 + Math.floor(i / LAST.length) * 5) % FIRST.length];
    const age = int(8, 82);
    const status = i === 46 ? 2 : i === 47 ? 5 : 0; // one inactive, one prospective
    const firstVisit = addMonths(today, -int(14, 120));
    const p = {
      PatNum,
      LName,
      FName,
      MiddleI: "",
      Preferred: chance(0.15) ? FName.slice(0, 3) : "",
      PatStatus: status,
      Gender: i % 2,
      Birthdate: `${Number(today.slice(0, 4)) - age}-${String(int(1, 12)).padStart(2, "0")}-${String(int(1, 28)).padStart(2, "0")}`,
      PriProv: 1,
      SecProv: chance(0.5) ? 2 : 3,
      DateFirstVisit: status === 5 ? MIN_DATE : firstVisit,
      Guarantor: PatNum,
      HmPhone: "",
      WirelessPhone: `(541) 555-01${String(i).padStart(2, "0")}`,
      Email: `${FName.toLowerCase()}.${LName.toLowerCase()}@example.com`,
      Address: `${100 + i} Example St`,
      City: "Toledo",
      State: "OR",
      Zip: "97391",
      ChartNumber: "",
      BalTotal: chance(0.2) ? int(20, 900) : 0,
      InsEst: 0,
      age,
    };
    o.patient.push(p);
    pats.push(p);
  }

  // ---------------------------------------------------------------- insurance
  for (const [i, p] of pats.entries()) {
    if (p.PatStatus === 5 || i % 4 === 3) continue; // about a quarter uninsured
    const PlanNum = (i % 5) + 1;
    const sub = { InsSubNum: n.sub++, PlanNum, Subscriber: p.PatNum, DateEffective: addMonths(p.DateFirstVisit, -1), SubscriberID: `FAKE${p.PatNum}` };
    o.inssub.push(sub);
    o.patplan.push({ PatPlanNum: n.patplan++, PatNum: p.PatNum, InsSubNum: sub.InsSubNum, Ordinal: 1, Relationship: 0 });
    p.plan = { PlanNum, InsSubNum: sub.InsSubNum };
    if (i % 9 === 0) {
      const sub2 = { InsSubNum: n.sub++, PlanNum: 4, Subscriber: p.PatNum, DateEffective: p.DateFirstVisit, SubscriberID: `FAKE${p.PatNum}B` };
      o.inssub.push(sub2);
      o.patplan.push({ PatPlanNum: n.patplan++, PatNum: p.PatNum, InsSubNum: sub2.InsSubNum, Ordinal: 2, Relationship: 1 });
    }
  }

  // ---------------------------------------------------------------- history
  // Hygiene visits every ~6 months up to each patient's last visit; x-rays on their own cycles.
  for (const [i, p] of pats.entries()) {
    if (p.PatStatus === 5) continue;
    const lapsed = i % 6 === 5 || p.PatStatus === 2; // last seen 14-30 months ago
    let last = addDays(today, -(lapsed ? int(420, 900) : int(20, 175)));
    p.lastVisit = last;
    const visits = [];
    for (let d = last; d >= p.DateFirstVisit; d = addDays(addMonths(d, -6), int(-14, 14))) visits.push(d);
    const bwEvery = pick([12, 12, 18, 24]);
    let nextBw = null;
    let fmxDone = false;
    let panoDone = false;
    for (const d of visits) {
      if (weekday(d) === 0 || weekday(d) === 6) continue;
      const hyg = p.SecProv;
      const a = appt({ PatNum: p.PatNum, AptStatus: 2, AptDateTime: at(d, 8 * 60 + int(0, 14) * 30), minutes: 60, ProvNum: 1, ProvHyg: hyg, Op: hyg === 2 ? 3 : 4, IsHygiene: true, Confirmed: 22 });
      const codes = [p.age < 14 ? "D1120" : "D1110", "D0120"];
      if (nextBw === null || d <= nextBw) {
        codes.push("D0274");
        nextBw = addMonths(d, -bwEvery);
      }
      if (!fmxDone && i % 3 === 0 && d <= addMonths(today, -int(20, 70))) {
        codes.push("D0210");
        fmxDone = true;
      }
      if (!panoDone && i % 4 === 1 && d <= addMonths(today, -int(30, 80))) {
        codes.push("D0330");
        panoDone = true;
      }
      for (const c of codes) proc({ PatNum: p.PatNum, AptNum: a.AptNum, ProcDate: d, ProcStatus: 2, code: c, ProvNum: c === "D0120" ? 1 : hyg });
      describe(a);
    }
    // Some completed restorative work in the last few months.
    if (!lapsed && chance(0.45)) {
      const d = addDays(today, -int(3, 70));
      if (weekday(d) !== 0 && weekday(d) !== 6) {
        const tooth = pick(POSTERIOR);
        const c = pick(["D2391", "D2392", "D2740", "D2950"]);
        const a = appt({ PatNum: p.PatNum, AptStatus: 2, AptDateTime: at(d, 9 * 60 + int(0, 12) * 30), minutes: c === "D2740" ? 90 : 60, ProvNum: 1, Op: pick([1, 2]), Confirmed: 22 });
        proc({ PatNum: p.PatNum, AptNum: a.AptNum, ProcDate: d, ProcStatus: 2, code: c, ToothNum: tooth, Surf: c.startsWith("D23") ? "MO" : "" });
        describe(a);
        p.lastVisit = d > p.lastVisit ? d : p.lastVisit;
      }
    }
  }

  // ---------------------------------------------------------------- planned treatment
  for (const [i, p] of pats.entries()) {
    if (p.PatStatus === 5 || i % 5 === 4) continue; // some have nothing planned
    const count = int(1, 3);
    for (let k = 0; k < count; k++) {
      const [c, tooth, surf] = pick(PLANNED);
      const dtp = addDays(today, -int(5, 500));
      proc({ PatNum: p.PatNum, ProcDate: dtp, DateTP: dtp, ProcStatus: 1, code: c, ToothNum: tooth ? pick(POSTERIOR) : "", Surf: surf, Priority: pick([0, 501, 502, 503, 504]) });
    }
    if (i % 7 === 0) proc({ PatNum: p.PatNum, ProcDate: today, DateTP: addDays(today, -30), ProcStatus: 1, code: "D1110", ProvNum: p.SecProv }); // planned hygiene: left out of unscheduled lists
  }

  // ---------------------------------------------------------------- the schedule (today and the next 3 weeks)
  const active = pats.filter((p) => p.PatStatus === 0);
  const scheduleDays = [];
  for (let d = 0; scheduleDays.length < 15; d++) {
    const day = addDays(today, d);
    if (d === 0 || (weekday(day) !== 0 && weekday(day) !== 6)) scheduleDays.push(day);
  }
  // Provider schedules (Open Dental's schedule table, SchedType 1): the dentist 8-5 with lunch,
  // HYG1 8-5, HYG2 7-3:30 and off on Fridays.
  o.schedule = [];
  for (const day of scheduleDays) {
    const add = (ProvNum, StartTime, StopTime) => o.schedule.push({ ScheduleNum: o.schedule.length + 1, SchedDate: day, SchedType: 1, ProvNum, StartTime, StopTime, Status: 0 });
    add(1, "08:00:00", "12:00:00");
    add(1, "13:00:00", "17:00:00");
    add(2, "08:00:00", "17:00:00");
    if (weekday(day) !== 5) add(3, "07:00:00", "15:30:00");
  }
  // Blockouts (SchedType 2) and the operatories they cover (scheduleop), as Ryan's block
  // scheduling (#75): a PRODUCTION block in Op 1 most mornings, a FILLS/EXT block in Op 2 on
  // Tuesdays and Wednesdays, and lunch across the doctor's operatories.
  o.scheduleop = [];
  for (const day of scheduleDays) {
    const block = (type, StartTime, StopTime, ops) => {
      const ScheduleNum = o.schedule.length + 1;
      o.schedule.push({ ScheduleNum, SchedDate: day, SchedType: 2, ProvNum: 0, BlockoutType: type, StartTime, StopTime, Status: 0, Note: "" });
      for (const OperatoryNum of ops) o.scheduleop.push({ ScheduleOpNum: o.scheduleop.length + 1, ScheduleNum, OperatoryNum });
    };
    if (weekday(day) !== 5) block(485, "08:00:00", "11:00:00", [1]);
    if (weekday(day) === 2 || weekday(day) === 3) block(494, "13:00:00", "15:00:00", [2]);
    block(258, "12:00:00", "13:00:00", [1, 2]);
  }
  let cursor = 0;
  const nextPatient = () => active[cursor++ % active.length];
  for (const [dayIndex, day] of scheduleDays.entries()) {
    const perDay = dayIndex === 0 ? 12 : int(4, 8);
    for (let k = 0; k < perDay; k++) {
      const p = nextPatient();
      if (p.lastVisit && p.lastVisit < addDays(today, -400) && dayIndex > 0) continue; // lapsed patients stay unscheduled
      const hygiene = k % 2 === 0;
      const start = 8 * 60 + Math.floor(k / 2) * 60 + (hygiene ? 0 : 30);
      const isToday = dayIndex === 0;
      const status = isToday && k === 3 ? 5 : isToday && k < 2 ? 2 : 1; // two finished, one broken today
      const a = appt({
        PatNum: p.PatNum,
        AptStatus: status,
        AptDateTime: at(day, start),
        minutes: hygiene ? 60 : 90,
        ProvNum: 1,
        ProvHyg: hygiene ? p.SecProv : 0,
        Op: hygiene ? (p.SecProv === 2 ? 3 : 4) : (k % 4 === 1 ? 1 : 2),
        IsHygiene: hygiene,
        IsNewPatient: k === 5 && isToday,
        Confirmed: isToday ? pick([22, 22, 23]) : pick([21, 22, 23]),
      });
      if (hygiene) {
        for (const c of [p.age < 14 ? "D1120" : "D1110", "D0120"]) proc({ PatNum: p.PatNum, AptNum: a.AptNum, ProcDate: day, ProcStatus: status === 2 ? 2 : 1, code: c, ProvNum: c === "D0120" ? 1 : p.SecProv });
      } else {
        // Move one of the patient's planned procedures onto this appointment.
        const tp = o.procedurelog.find((x) => x.PatNum === p.PatNum && x.ProcStatus === 1 && !x.AptNum && x.CodeNum !== code("D1110").CodeNum);
        if (tp) {
          tp.AptNum = a.AptNum;
          tp.ProcDate = day;
          if (status === 2) tp.ProcStatus = 2;
        } else proc({ PatNum: p.PatNum, AptNum: a.AptNum, ProcDate: day, ProcStatus: status === 2 ? 2 : 1, code: "D2392", ToothNum: pick(POSTERIOR), Surf: "DO" });
      }
      describe(a);
    }
  }
  // A planned (not yet scheduled) appointment: its procedures still count as unscheduled.
  {
    const p = active[5];
    const a = appt({ PatNum: p.PatNum, AptStatus: 6, AptDateTime: MIN_DATETIME, minutes: 90, Op: 0 });
    const tp = o.procedurelog.find((x) => x.PatNum === p.PatNum && x.ProcStatus === 1 && !x.AptNum);
    if (tp) tp.PlannedAptNum = a.AptNum;
  }

  // ---------------------------------------------------------------- insurance used this year
  for (const p of pats) {
    if (!p.plan) continue;
    const plan = o.insplan.find((x) => x.PlanNum === p.plan.PlanNum);
    const [y, m] = today.split("-").map(Number);
    const mr = plan.MonthRenew || 1;
    const yearStart = `${m >= mr ? y : y - 1}-${String(mr).padStart(2, "0")}-01`;
    for (const pr of o.procedurelog) {
      if (pr.PatNum !== p.PatNum || pr.ProcStatus !== 2 || pr.ProcDate < yearStart || pr.ProcDate > today) continue;
      const c = o.procedurecode.find((x) => x.CodeNum === pr.CodeNum).ProcCode;
      if (c === "~GRP~") continue;
      const pct = /^D(0|1)/.test(c) ? 1 : /^D(2[1-3]|4|7)/.test(c) ? 0.8 : 0.5;
      const est = Math.round(pr.ProcFee * pct * 100) / 100;
      const pending = pr.ProcDate > addDays(today, -21);
      o.claimproc.push({
        ClaimProcNum: n.claimproc++,
        PatNum: p.PatNum,
        ProcNum: pr.ProcNum,
        InsSubNum: p.plan.InsSubNum,
        PlanNum: p.plan.PlanNum,
        ProvNum: pr.ProvNum,
        Status: pending ? 0 : 1,
        ProcDate: pr.ProcDate,
        DateCP: pending ? MIN_DATE : addDays(pr.ProcDate, 18),
        InsPayEst: est,
        InsPayAmt: pending ? 0 : est,
        WriteOff: Math.round(pr.ProcFee * 0.1 * 100) / 100,
      });
    }
  }
  // One patient has used their whole annual maximum.
  {
    const p = pats.find((x) => x.plan && x.plan.PlanNum === 2);
    if (p) o.claimproc.push({ ClaimProcNum: n.claimproc++, PatNum: p.PatNum, ProcNum: 0, InsSubNum: p.plan.InsSubNum, PlanNum: 2, ProvNum: 1, Status: 1, ProcDate: addDays(today, -60), DateCP: addDays(today, -40), InsPayEst: 1000, InsPayAmt: 1000, WriteOff: 0 });
  }

  // ---------------------------------------------------------------- procedure notes (some unsigned)
  let k = 0;
  for (const pr of o.procedurelog) {
    if (pr.ProcStatus !== 2 || pr.ProcDate < addDays(today, -60)) continue;
    const c = o.procedurecode.find((x) => x.CodeNum === pr.CodeNum).ProcCode;
    if (c === "D0120") continue;
    const signed = k++ % 3 !== 0;
    o.procnote.push({
      ProcNoteNum: n.note++,
      PatNum: pr.PatNum,
      ProcNum: pr.ProcNum,
      EntryDateTime: `${pr.ProcDate} 17:${String(10 + (k % 40)).padStart(2, "0")}:00`,
      UserNum: 1,
      Note: `Demo note: ${c} completed. (Fake data.)`,
      Signature: signed ? "demo-signature" : "",
      SigIsTopaz: 0,
    });
  }

  // ---------------------------------------------------------------- lab cases for upcoming crowns
  const crown = new Set(["D2740", "D6058", "D2750"].map((c) => code(c).CodeNum));
  let labCount = 0;
  for (const pr of o.procedurelog) {
    if (!crown.has(pr.CodeNum) || pr.ProcStatus !== 1 || !pr.AptNum || labCount >= 6) continue;
    const a = o.appointment.find((x) => x.AptNum === pr.AptNum);
    if (!a || a.AptStatus !== 1) continue;
    const seat = a.AptDateTime.slice(0, 10);
    const outside = labCount % 2 === 1;
    const sent = addDays(seat, outside ? -12 : -2);
    o.labcase.push({
      LabCaseNum: n.lab++,
      PatNum: pr.PatNum,
      LaboratoryNum: outside ? 2 : 1,
      AptNum: a.AptNum,
      PlannedAptNum: 0,
      ProvNum: 1,
      DateTimeCreated: `${addDays(sent, -1)} 10:00:00`,
      DateTimeSent: sent <= today ? `${sent} 15:00:00` : MIN_DATETIME,
      DateTimeDue: `${addDays(seat, -1)} 12:00:00`,
      DateTimeRecd: labCount === 0 && sent <= today ? `${addDays(today, -1)} 11:00:00` : MIN_DATETIME,
      DateTimeChecked: MIN_DATETIME,
      Instructions: `Tooth #${pr.ToothNum}, shade A2 (fake)`,
    });
    labCount++;
  }

  addHistory(o, { today, seed, code, appt, proc, pats });

  for (const p of o.patient) {
    delete p.age;
    delete p.plan;
    delete p.lastVisit;
  }
  return o;
}

/**
 * Two years of invented practice money and follow-up (issue #42), added after everything
 * above with its own random numbers so the rest of the office is unchanged: restorative
 * work most clinic days, insurance claims and payments, patient payments, adjustments,
 * balances by age, recalls, and past lab cases (some never marked received).
 */
function addHistory(o, { today, seed, code, appt, proc, pats }) {
  const rnd = mulberry32(seed * 7919 + 17);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const chance = (p) => rnd() < p;
  const money = (v) => Math.round(v * 100) / 100;
  const active = pats.filter((p) => p.PatStatus === 0);
  const codeOf = (pl) => o.procedurecode.find((c) => c.CodeNum === pl.CodeNum).ProcCode;

  o.adjustment = [];
  o.paysplit = [];
  o.claim = [];
  o.recalltype = [
    { RecallTypeNum: 1, Description: "Prophy", DefaultInterval: "6m" },
    { RecallTypeNum: 2, Description: "Perio", DefaultInterval: "3m" },
  ];
  o.recall = [];
  const n = { claim: 110001, claimproc: 140001, split: 150001, adj: 160001, recall: 170001, lab: 190001 };
  const WORK = [
    ["D2391", 6, "O"], ["D2392", 6, "MO"], ["D2393", 3, "MOD"], ["D2740", 3, ""], ["D2950", 2, ""], ["D7140", 2, ""], ["D7210", 1, ""],
    ["D3330", 1, ""], ["D6010", 1, ""], ["D6058", 1, ""], ["D4341", 2, ""], ["D9944", 1, ""], ["D0140", 2, ""], ["D2140", 1, "O"],
  ].flatMap(([c, w, s]) => Array(w).fill([c, s]));

  // ---- new patients: about one every two to three weeks (comprehensive exam, x-rays, cleaning)
  let np = 2001;
  for (let d = addDays(today, -728); d < today; d = addDays(d, int(10, 24))) {
    if (weekday(d) === 0 || weekday(d) >= 5) continue;
    const i = np - 2001;
    const taken = new Set(o.patient.map((x) => `${x.FName} ${x.LName}`));
    let FName, LName;
    for (let j = 0; ; j++) {
      FName = FIRST[(i * 5 + 11 + j) % FIRST.length];
      LName = LAST[(i * 11 + 7 + j * 3) % LAST.length];
      if (!taken.has(`${FName} ${LName}`)) break;
    }
    const p = {
      PatNum: np++, LName, FName, MiddleI: "", Preferred: "", PatStatus: 0, Gender: i % 2,
      Birthdate: `${Number(today.slice(0, 4)) - int(18, 75)}-${String(int(1, 12)).padStart(2, "0")}-${String(int(1, 28)).padStart(2, "0")}`,
      PriProv: 1, SecProv: chance(0.5) ? 2 : 3, DateFirstVisit: d, Guarantor: 0, HmPhone: "",
      WirelessPhone: `(541) 555-02${String(i % 100).padStart(2, "0")}`, Email: `${FName.toLowerCase()}.${LName.toLowerCase()}${i}@example.com`,
      Address: `${300 + i} Sample Ave`, City: "Newport", State: "OR", Zip: "97365", ChartNumber: "", BalTotal: 0, InsEst: 0,
    };
    p.Guarantor = p.PatNum;
    o.patient.push(p);
    pats.push(p);
    active.push(p);
    const a = appt({ PatNum: p.PatNum, AptStatus: 2, AptDateTime: `${d} 13:00:00`, minutes: 90, ProvNum: 1, ProvHyg: p.SecProv, Op: p.SecProv === 2 ? 3 : 4, IsHygiene: true, IsNewPatient: true, Confirmed: 22 });
    for (const c of ["D0150", "D0210", "D1110"]) proc({ PatNum: p.PatNum, AptNum: a.AptNum, ProcDate: d, ProcStatus: 2, code: c, ProvNum: c === "D1110" ? p.SecProv : 1 });
    a.ProcDescript = "D0150, D0210, D1110";
  }

  // ---- planned treatment the Daysheet groups: a crown with its buildup on one tooth, and
  // an implant crown with its abutment (neither scheduled)
  {
    const unscheduled = active.filter((p) => !o.appointment.some((a) => a.PatNum === p.PatNum && a.AptStatus === 1 && a.AptDateTime.slice(0, 10) >= today));
    const [a, b] = unscheduled.slice(-2);
    if (a) for (const c of ["D2950", "D2740"]) proc({ PatNum: a.PatNum, ProcDate: today, DateTP: addDays(today, -21), ProcStatus: 1, code: c, ToothNum: "19", ProvNum: 1 });
    if (b) for (const c of ["D6057", "D6058"]) proc({ PatNum: b.PatNum, ProcDate: today, DateTP: addDays(today, -35), ProcStatus: 1, code: c, ToothNum: "30", ProvNum: 1 });
  }

  // ---- a discount plan with no annual maximum on file, for one uninsured patient
  {
    o.carrier.push({ CarrierNum: 5, CarrierName: "Demo Savings Plan" });
    o.insplan.push({ PlanNum: 6, CarrierNum: 5, GroupName: "Member savings", GroupNum: "FAKE-600", MonthRenew: 0, PlanType: "" });
    const p = active.find((x) => !x.plan && !o.patplan.some((pp) => pp.PatNum === x.PatNum));
    if (p) {
      const InsSubNum = 79001;
      o.inssub.push({ InsSubNum, PlanNum: 6, Subscriber: p.PatNum, DateEffective: addMonths(today, -8), SubscriberID: `FAKE${p.PatNum}D` });
      o.patplan.push({ PatPlanNum: 89001, PatNum: p.PatNum, InsSubNum, Ordinal: 1, Relationship: 0 });
    }
  }

  // ---- restorative work, Monday to Thursday, for two years up to yesterday
  const work = [];
  for (let d = addDays(today, -730); d < today; d = addDays(d, 1)) {
    const wd = weekday(d);
    if (wd === 0 || wd >= 5) continue;
    for (let k = int(wd === 4 ? 1 : 2, wd === 4 ? 3 : 6); k > 0; k--) {
      const p = pick(active);
      if (p.DateFirstVisit > d) continue;
      const [c, surf] = pick(WORK);
      const area = code(c).TreatArea;
      work.push(proc({ PatNum: p.PatNum, ProcDate: d, DateTP: addDays(d, -int(7, 60)), ProcStatus: 2, code: c, ToothNum: area === "Tooth" || area === "Surf" ? pick(POSTERIOR) : "", Surf: area === "Surf" ? surf : "", ProvNum: 1 }));
    }
  }

  // ---- insurance claims (one per patient per day), then what the patient paid
  const byVisit = new Map();
  for (const pl of work) {
    const k = `${pl.PatNum}|${pl.ProcDate}`;
    if (!byVisit.has(k)) byVisit.set(k, []);
    byVisit.get(k).push(pl);
  }
  // Insurance pays up to the plan's annual maximum each benefit year (what the office's
  // own current-year claims already used counts too), so most patients have benefits left.
  const annualMax = (PlanNum) => (o.benefit.find((b) => b.PlanNum === PlanNum && b.MonetaryAmt > 0 && b.CodeNum === 0) || {}).MonetaryAmt || Infinity;
  const yearOf = (PlanNum, date) => {
    const mr = (o.insplan.find((x) => x.PlanNum === PlanNum) || {}).MonthRenew || 1;
    const [y, m] = date.split("-").map(Number);
    return `${m >= mr ? y : y - 1}-${mr}`;
  };
  const used = new Map();
  for (const cp of o.claimproc) {
    const k = `${cp.InsSubNum}|${yearOf(cp.PlanNum, cp.ProcDate)}`;
    used.set(k, (used.get(k) || 0) + (cp.Status === 0 ? cp.InsPayEst : cp.InsPayAmt));
  }
  const owed = new Map(); // PatNum -> [{ date, amt }]
  const owe = (PatNum, date, amt) => {
    if (!owed.has(PatNum)) owed.set(PatNum, []);
    owed.get(PatNum).push({ date, amt });
  };
  for (const procs of byVisit.values()) {
    const p = pats.find((x) => x.PatNum === procs[0].PatNum);
    const date = procs[0].ProcDate;
    const age = (new Date(today) - new Date(date)) / 86400000;
    let patPart = 0;
    if (p.plan) {
      const status = age > 45 ? "R" : age > 10 ? "S" : pick(["U", "W", "H", "S"]);
      const sent = status === "R" || status === "S" ? addDays(date, int(0, 3)) : MIN_DATE;
      const claim = { ClaimNum: n.claim++, PatNum: p.PatNum, PlanNum: p.plan.PlanNum, InsSubNum: p.plan.InsSubNum, ProvTreat: 1, DateService: date, DateSent: sent, DateReceived: MIN_DATE, ClaimStatus: status, ClaimType: "P", ClaimFee: 0, InsPayEst: 0, InsPayAmt: 0, WriteOff: 0 };
      const paidOn = status === "R" ? addDays(sent, int(12, 35)) : MIN_DATE;
      if (status === "R") claim.DateReceived = paidOn;
      const yk = `${p.plan.InsSubNum}|${yearOf(p.plan.PlanNum, date)}`;
      for (const pl of procs) {
        const c = codeOf(pl);
        const pct = /^D(0|1)/.test(c) ? 1 : /^D(2[1-3]|4|7)/.test(c) ? 0.8 : 0.5;
        const writeOff = money(pl.ProcFee * (chance(0.1) ? 0 : 0.12));
        const left = Math.max(0, annualMax(p.plan.PlanNum) - (used.get(yk) || 0));
        const est = money(Math.min((pl.ProcFee - writeOff) * pct, left));
        used.set(yk, (used.get(yk) || 0) + est);
        const paid = status === "R" ? money(est * (chance(0.15) ? 0.8 : 1)) : 0;
        o.claimproc.push({ ClaimProcNum: n.claimproc++, ClaimNum: claim.ClaimNum, PatNum: p.PatNum, ProcNum: pl.ProcNum, InsSubNum: p.plan.InsSubNum, PlanNum: p.plan.PlanNum, ProvNum: pl.ProvNum, Status: status === "R" ? 1 : 0, ProcDate: date, DateCP: paidOn, InsPayEst: est, InsPayAmt: paid, WriteOff: writeOff });
        claim.ClaimFee = money(claim.ClaimFee + pl.ProcFee);
        claim.InsPayEst = money(claim.InsPayEst + est);
        claim.InsPayAmt = money(claim.InsPayAmt + paid);
        claim.WriteOff = money(claim.WriteOff + writeOff);
        patPart += pl.ProcFee - writeOff - (status === "R" ? paid : est);
      }
      o.claim.push(claim);
    } else {
      patPart = procs.reduce((a, pl) => a + pl.ProcFee, 0);
    }
    patPart = money(patPart);
    if (patPart <= 0) continue;
    // Most pay at the visit or within six weeks; a few recent ones still owe.
    const late = age < 120 && chance(0.18);
    if (late) {
      owe(p.PatNum, date, patPart);
      continue;
    }
    const payDay = chance(0.6) ? date : addDays(date, int(5, 40));
    if (payDay >= today) {
      owe(p.PatNum, date, patPart);
      continue;
    }
    for (const pl of procs) {
      const share = money(patPart * (pl.ProcFee / procs.reduce((a, x) => a + x.ProcFee, 0)));
      if (share > 0) o.paysplit.push({ SplitNum: n.split++, PatNum: p.PatNum, ProvNum: pl.ProvNum, ProcNum: pl.ProcNum, DatePay: payDay, SplitAmt: share, PayNum: n.split });
    }
  }

  // ---- adjustments: courtesy and family discounts, a few finance charges
  for (let m = 23; m >= 0; m--) {
    const first = addMonths(today.slice(0, 8) + "01", -m);
    for (let k = int(3, 8); k > 0; k--) {
      const d = addDays(first, int(0, 27));
      if (d >= today) continue;
      const p = pick(active);
      const charge = chance(0.15);
      o.adjustment.push({ AdjNum: n.adj++, PatNum: p.PatNum, ProvNum: 1, AdjDate: d, ProcDate: d, AdjAmt: charge ? int(5, 25) : -int(25, 180), AdjType: charge ? 2 : 1, AdjNote: charge ? "Finance charge (fake)" : "Courtesy discount (fake)" });
    }
  }

  // ---- balances by age (Open Dental keeps them on the guarantor)
  for (const p of o.patient) {
    p.Bal_0_30 = 0;
    p.Bal_31_60 = 0;
    p.Bal_61_90 = 0;
    p.BalOver90 = 0;
    p.InsEst = 0;
    for (const { date, amt } of owed.get(p.PatNum) || []) {
      const age = (new Date(today) - new Date(date)) / 86400000;
      const k = age <= 30 ? "Bal_0_30" : age <= 60 ? "Bal_31_60" : age <= 90 ? "Bal_61_90" : "BalOver90";
      p[k] = money(p[k] + amt);
    }
    p.InsEst = money(o.claimproc.filter((cp) => cp.PatNum === p.PatNum && cp.Status === 0 && cp.ClaimNum).reduce((a, cp) => a + cp.InsPayEst, 0));
    p.BalTotal = money(p.Bal_0_30 + p.Bal_31_60 + p.Bal_61_90 + p.BalOver90);
  }
  // Two credit balances (overpaid).
  for (const p of active.slice(3, 5)) {
    p.Bal_0_30 = -int(20, 90);
    p.Bal_31_60 = p.Bal_61_90 = p.BalOver90 = 0;
    p.BalTotal = p.Bal_0_30;
  }

  // ---- recalls: due six months (perio three) after the last hygiene visit
  for (const p of pats) {
    if (p.PatStatus === 5) continue;
    const hyg = o.appointment.filter((a) => a.PatNum === p.PatNum && a.IsHygiene && a.AptStatus === 2).map((a) => a.AptDateTime.slice(0, 10)).sort();
    const last = hyg[hyg.length - 1];
    if (!last) continue;
    const perio = o.procedurelog.some((pl) => pl.PatNum === p.PatNum && codeOf(pl) === "D4910" && pl.ProcStatus === 2);
    const next = o.appointment.filter((a) => a.PatNum === p.PatNum && a.IsHygiene && a.AptStatus === 1 && a.AptDateTime.slice(0, 10) >= today).map((a) => a.AptDateTime.slice(0, 10)).sort()[0];
    o.recall.push({ RecallNum: n.recall++, PatNum: p.PatNum, RecallTypeNum: perio ? 2 : 1, DateDue: addMonths(last, perio ? 3 : 6), DatePrevious: last, DateScheduled: next || MIN_DATE, IsDisabled: o.recall.length === 7 ? 1 : 0, RecallInterval: perio ? "3m" : "6m" });
  }

  // ---- insurance details for the Insurance module (issue #55): carrier contact and payer
  // IDs, coverage categories, coinsurance and deductibles, a code group, deductibles met,
  // and a few "Benefits verified" notes. All invented.
  const CONTACT = {
    1: { ElectID: "00001", Phone: "(800) 555-0101", Address: "100 Example Way", City: "Portland", State: "OR", Zip: "97201" },
    2: { ElectID: "00002", Phone: "(800) 555-0102", Address: "200 Sample St", City: "Salem", State: "OR", Zip: "97301" },
    3: { ElectID: "00003", Phone: "(800) 555-0103", Address: "300 Demo Blvd", City: "Eugene", State: "OR", Zip: "97401" },
    4: { ElectID: "00004", Phone: "(800) 555-0104", Address: "400 Test Ave", City: "Bend", State: "OR", Zip: "97701" },
    5: { ElectID: "", Phone: "(800) 555-0105", Address: "", City: "", State: "", Zip: "" },
  };
  for (const c of o.carrier) Object.assign(c, CONTACT[c.CarrierNum] || {});
  for (const ip of o.insplan) ip.PlanNote = ip.PlanNote || (ip.PlanNum === 3 ? "Benefit year starts July 1 (invented note)." : "");
  for (const s of o.inssub) s.DateTerm = s.DateTerm || MIN_DATE;
  for (const pp of o.patplan) pp.PatID = pp.PatID || "";
  o.covcat = [
    { CovCatNum: 1, Description: "Diagnostic", EbenefitCat: 4, CatOrder: 0 },
    { CovCatNum: 2, Description: "Preventive", EbenefitCat: 12, CatOrder: 1 },
    { CovCatNum: 3, Description: "Restorative", EbenefitCat: 13, CatOrder: 2 },
    { CovCatNum: 4, Description: "Endo", EbenefitCat: 5, CatOrder: 3 },
    { CovCatNum: 5, Description: "Crowns", EbenefitCat: 3, CatOrder: 4 },
    { CovCatNum: 6, Description: "Implants", EbenefitCat: 7, CatOrder: 5 },
  ];
  o.codegroup = [{ CodeGroupNum: 1, GroupName: "BWs", ProcCodes: "D0272,D0274" }];
  let bn = Math.max(0, ...o.benefit.map((b) => b.BenefitNum)) + 1;
  const pct = { 1: [100, 100, 80, 80, 50, 0], 2: [100, 100, 70, 50, 50, 50], 3: [100, 100, 80, 80, 60, 0], 4: [100, 100, 80, 80, 50, 50], 5: [100, 80, 60, 50, 50, 0] };
  for (const [PlanNum, list] of Object.entries(pct)) {
    list.forEach((Percent, i) => o.benefit.push({ BenefitNum: bn++, PlanNum: Number(PlanNum), PatPlanNum: 0, CovCatNum: i + 1, BenefitType: 1, Percent, MonetaryAmt: -1, TimePeriod: 0, QuantityQualifier: 0, Quantity: 0, CodeNum: 0, CodeGroupNum: 0, CoverageLevel: 0 }));
    o.benefit.push({ BenefitNum: bn++, PlanNum: Number(PlanNum), PatPlanNum: 0, CovCatNum: 0, BenefitType: 2, Percent: -1, MonetaryAmt: PlanNum === "2" ? 75 : 50, TimePeriod: PlanNum === "3" ? 1 : 2, QuantityQualifier: 0, Quantity: 0, CodeNum: 0, CodeGroupNum: 0, CoverageLevel: 1 });
  }
  o.benefit.push({ BenefitNum: bn++, PlanNum: 1, PatPlanNum: 0, CovCatNum: 0, BenefitType: 5, Percent: -1, MonetaryAmt: -1, TimePeriod: 1, QuantityQualifier: 1, Quantity: 1, CodeNum: 0, CodeGroupNum: 1, CoverageLevel: 0 });
  // Deductibles applied: the first received claim of each benefit year takes the deductible.
  const dedDone = new Set();
  for (const cp of o.claimproc.slice().sort((a, b) => (a.ProcDate < b.ProcDate ? -1 : 1))) {
    cp.DedApplied = cp.DedApplied || 0;
    const k = `${cp.InsSubNum}|${yearOf(cp.PlanNum, cp.ProcDate)}`;
    if (cp.Status === 1 && !dedDone.has(k) && cp.InsPayAmt > 0) {
      dedDone.add(k);
      cp.DedApplied = 50;
    }
  }
  let cn = Math.max(0, ...o.commlog.map((c) => c.CommlogNum || 0), 300000) + 1;
  for (const pp of o.patplan.filter((x) => x.Ordinal === 1).slice(0, 6)) {
    o.commlog.push({ CommlogNum: cn++, PatNum: pp.PatNum, CommDateTime: `${addDays(today, -int(5, 200))} 10:15:00`, CommType: 0, Mode_: 2, SentOrReceived: 0, Note: "Benefits verified with the carrier (invented). Max and deductible as on file.", UserNum: 0 });
  }

  // ---- Open Dental's own insurance verification (insverify, issue #60): VerifyType 2 =
  // the patient's enrollment (FKey PatPlanNum), 1 = the plan's benefits (FKey PlanNum).
  // One patient verified recently, one long ago, the rest never; no plan-level ones.
  {
    const primaries = o.patplan.filter((x) => x.Ordinal === 1);
    o.insverify = primaries.map((pp, i) => ({
      InsVerifyNum: 400001 + i,
      VerifyType: 2,
      FKey: pp.PatPlanNum,
      DateLastVerified: i === 0 ? addDays(today, -5) : i === 1 ? addDays(today, -200) : MIN_DATE,
      DateLastAssigned: MIN_DATE,
      Note: "",
    }));
  }

  // ---- past lab cases for the crowns of the last year, each with its seat appointment
  const crowns = work.filter((pl) => ["D2740", "D6058"].includes(codeOf(pl)) && pl.ProcDate >= addDays(today, -365)).sort((a, b) => (a.ProcDate < b.ProcDate ? -1 : 1));
  for (const [i, pl] of crowns.entries()) {
    const inHouse = i % 3 !== 0; // most are milled in the office the same day
    const seatDay = pl.ProcDate;
    const seat = appt({ PatNum: pl.PatNum, AptStatus: 2, AptDateTime: `${seatDay} 10:00:00`, minutes: 60, ProvNum: 1, Op: 1, Confirmed: 22 });
    seat.ProcDescript = codeOf(pl);
    pl.AptNum = seat.AptNum;
    const sent = inHouse ? seatDay : addDays(seatDay, -int(10, 16));
    const due = inHouse ? seatDay : addDays(seatDay, -1);
    const recd = inHouse ? seatDay : addDays(sent, int(6, 14));
    // A few were never marked received (the cleanup list), a few marked received at the seat time.
    const never = i % 11 === 4;
    const atSeat = i % 13 === 6;
    o.labcase.push({
      LabCaseNum: n.lab++,
      PatNum: pl.PatNum,
      LaboratoryNum: inHouse ? 1 : 2,
      AptNum: seat.AptNum,
      PlannedAptNum: 0,
      ProvNum: 1,
      DateTimeCreated: `${addDays(sent, inHouse ? 0 : -1)} 09:00:00`,
      DateTimeSent: `${sent} ${inHouse ? "09:30" : "15:00"}:00`,
      DateTimeDue: `${due} 12:00:00`,
      DateTimeRecd: never ? MIN_DATETIME : atSeat ? seat.AptDateTime : `${recd} ${inHouse ? "09:45" : "11:00"}:00`,
      DateTimeChecked: never ? MIN_DATETIME : `${recd} ${inHouse ? "09:50" : "14:00"}:00`,
      Instructions: `Tooth #${pl.ToothNum}, shade A2 (fake)`,
    });
  }

  // Time clock (#79): five invented staff clock in on clinic days (Mon-Thu), with a lunch
  // out and back in; one adjustment. Only totals ever leave the demo.
  o.employee = ["Front A", "Front B", "Assistant A", "Assistant B", "Hygienist A"].map((name, i) => ({ EmployeeNum: i + 1, FName: name, LName: "(fake)", IsHidden: 0 }));
  o.clockevent = [];
  o.timeadjust = [];
  let ce = 1;
  const tm = (d, mins) => `${d} ${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}:00`;
  for (let d = addDays(today, -400); d < today; d = addDays(d, 1)) {
    const wd = weekday(d);
    if (wd === 0 || wd >= 5) continue;
    for (const e of o.employee) {
      if (chance(0.08)) continue; // a day off now and then
      const start = 7 * 60 + 30 + int(0, 4) * 5;
      const end = wd === 4 ? 14 * 60 + int(0, 3) * 10 : 17 * 60 + int(0, 3) * 10;
      const lunch = 12 * 60 + int(0, 2) * 10;
      const ev = (a, b, status) => o.clockevent.push({ ClockEventNum: ce++, EmployeeNum: e.EmployeeNum, TimeEntered1: tm(d, a), TimeDisplayed1: tm(d, a), TimeEntered2: tm(d, b), TimeDisplayed2: tm(d, b), ClockStatus: status, Adjust: "00:00:00", AdjustAuto: "00:00:00", AdjustIsOverridden: 0 });
      if (wd === 4) ev(start, end, 0);
      else (ev(start, lunch, 1), ev(lunch + 60, end, 0));
    }
  }
  o.timeadjust.push({ TimeAdjustNum: 1, EmployeeNum: 3, TimeEntry: `${addDays(today, -30)} 12:00:00`, RegHours: "01:30:00", OTimeHours: "00:00:00", Note: "Forgot to clock in (fake)" });

  // Referral sources (#82): where new patients came from. A source, a referring doctor, a patient
  // who referred someone, and another person (whose name a report must never show).
  const someone = o.patient.find((pt) => pt.PatStatus === 0);
  o.referral = [
    { ReferralNum: 1, LName: "WORD OF MOUTH", FName: "", NotPerson: 1, IsDoctor: 0, PatNum: 0 },
    { ReferralNum: 2, LName: "Facebook", FName: "", NotPerson: 1, IsDoctor: 0, PatNum: 0 },
    { ReferralNum: 3, LName: "Rivera (fake)", FName: "Dana", NotPerson: 0, IsDoctor: 1, PatNum: 0 },
    { ReferralNum: 4, LName: someone.LName, FName: someone.FName, NotPerson: 0, IsDoctor: 0, PatNum: someone.PatNum },
    { ReferralNum: 5, LName: "Neighbor (fake)", FName: "Sam", NotPerson: 0, IsDoctor: 0, PatNum: 0 },
  ];
  o.refattach = [];
  for (const pt of o.patient) {
    if (!pt.DateFirstVisit || pt.DateFirstVisit < "1900") continue;
    const k = pt.PatNum % 6; // 0 = no referral recorded ("Unknown")
    if (k) o.refattach.push({ RefAttachNum: o.refattach.length + 1, ReferralNum: k === 5 ? 5 : k, PatNum: pt.PatNum, RefType: 1, ItemOrder: 0 });
  }
}

module.exports = { buildOffice, addDays, addMonths, localToday, MIN_DATE, MIN_DATETIME };
