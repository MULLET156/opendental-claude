"use strict";
/**
 * What each TDC Office module may do through the gateway (CONTRACT.md §7: each
 * module has its own key with the narrowest allow list that works). Used by the
 * demo gateway, and by `node gateway/cli.js new-key <name> --preset <module>` for
 * the real one.
 *
 * Voice Charting writes to the chart, the Lab Tracker to lab cases, and Insurance to
 * insurance plans, coverage, benefits and commlogs; nothing else writes.
 * Nothing here signs notes. The Supply Room and Maintenance Tracker don't use Open Dental
 * (manifest "opendental": "none", CONTRACT §1) and get no key.
 */

const READ_PATIENT = ["/patients", "/patients/*"];

const PRESETS = {
  daysheet: {
    description: "Dental Daysheet: read today's schedule, x-rays, unscheduled treatment and lab cases; one write: plan an x-ray on a patient's upcoming appointment (action plan_xray, #78).",
    actions: ["plan_xray"],
    allow: [{ methods: ["GET"], paths: [...READ_PATIENT, "/appointments", "/appointments/*", "/providers", "/operatories", "/definitions", "/procedurelogs", "/labcases", "/labcases/*", "/laboratories"] }],
    reports: ["daysheet", "daysheet_goals", "goals_by_day", "production_by_day", "production_by_provider", "plan_status", "daily_wins", "next_openings", "xray_history", "unscheduled_treatment", "unscheduled_by_patient", "unscheduled_totals", "insurance_remaining", "lab_cases_open", "patient_treatment_plan", "operatories", "recall_for_patients", "frequency_history"],
  },
  finder: {
    description: "Treatment Finder: read-only patient filters and lists; adds call notes as commlogs (never edits or deletes).",
    maxRows: 5000, // #85: counts like "no future appointment" (6,379 at TDC) mustn't stop at 1,000
    // POST /commlogs: call notes (issue #65, TDC-Office-Plan #248, approved by Ryan 2026-12-01).
    allow: [
      { methods: ["GET"], paths: [...READ_PATIENT, "/appointments", "/providers", "/carriers", "/definitions", "/commlogs"] },
      { methods: ["POST"], paths: ["/commlogs"] },
    ],
    reports: ["unscheduled_treatment", "unscheduled_by_patient", "unscheduled_totals", "finder_counts", "no_future_appointment", "finder_patients", "insurance_remaining", "xray_history", "recall_overdue", "patient_treatment_plan", "patient_recall", "hygiene_lapsed", "booked_by_patient", "implants_to_restore"],
  },
  voice: {
    description: "Treatment Planner (was Voice Charting): read the chart, procedure default notes, Auto Notes, the tooth-numbering setting, fees (#162) and the office's diagnosis habits (dx_by_code); plan procedures, set priorities and status, add notes and group notes, write the Treatment Notes box (never signs).",
    allow: [
      {
        methods: ["GET"],
        paths: [...READ_PATIENT, "/procedurelogs", "/procedurelogs/*", "/procedurecodes", "/definitions", "/treatplans", "/treatplanattaches", "/proctps", "/procnotes", "/chartmodules/**", "/providers", "/toothinitials", "/patientnotes/*", "/appointments", "/appointments/*", "/autonotes", "/autonotecontrols",
          // Fees on the draft (#162): the fee schedule Open Dental uses (patient's, primary plan's, provider's) and its fees.
          "/fees", "/patplans", "/inssubs/*", "/insplans/*", "/providers/*"],
      },
      { methods: ["POST"], paths: ["/procedurelogs", "/procedurelogs/GroupNote", "/procnotes", "/treatplans", "/treatplans/Saved", "/treatplanattaches", "/toothinitials"] },
      { methods: ["PUT"], paths: ["/procedurelogs/*", "/treatplans/*", "/treatplanattaches/*", "/patientnotes/*"] },
      // Option B as a Saved plan, and Undo (Treatment Planner, Ryan 2026-12-13): delete an unsigned Saved plan
      // or an empty Inactive plan the draft made (core od_delete_treatment_plan checks both).
      { methods: ["DELETE"], paths: ["/procedurelogs/*", "/toothinitials/*", "/treatplans/*"] },
    ],
    reports: ["patient_treatment_plan", "unsigned_notes", "daysheet", "tooth_numbering", "procedure_buttons", "dx_by_code"],
    maxBodyBytes: 256 * 1024,
  },
  // Smart Notes (dental-office-suite, Ryan 2026-12-12): every visit's note. Reads the chart like
  // Treatment Planner; writes notes only (the visit's group note, appended procedure notes);
  // never plans, never charts procedures; signs only through sign_note (#5).
  notes: {
    description: "Smart Notes: read the chart, today's schedule, plans and notes; write the visit's group note and append to procedure notes; sign a note only on its own provider's tap (action sign_note); edit a completed note as a new unsigned version (action edit_note); add the office's own TDC Auto Notes (action autonotes_install, dry run first, adds only); change a planned procedure's surfaces or code, or remove it (action plan_change: planned, or completed today and not billed). Never adds, completes or charts procedures, never signs plans.",
    allow: [
      {
        methods: ["GET"],
        paths: [...READ_PATIENT, "/procedurelogs", "/procedurelogs/*", "/procedurecodes", "/definitions", "/treatplans", "/treatplanattaches", "/procnotes", "/chartmodules/**", "/providers", "/toothinitials", "/appointments", "/appointments/*", "/autonotes", "/autonotecontrols"],
      },
      { methods: ["POST"], paths: ["/procedurelogs/GroupNote", "/procnotes"] },
    ],
    reports: ["daysheet", "unsigned_notes", "patient_treatment_plan", "tooth_numbering", "procedure_buttons"],
    // The one way a note is signed: on its own provider's tap (dental-office-suite#5).
    // autonotes_install: the office's own "TDC …" Auto Notes, added only (#138).
    // plan_change: a planned procedure's surfaces/code, or remove it; never completed work (#142).
    // edit_note: a new unsigned version of a completed note (dental-office-suite#285).
    actions: ["sign_note", "edit_note", "autonotes_install", "plan_change"],
    maxBodyBytes: 256 * 1024,
  },

  insurance: {
    description: "Insurance: read patients' coverage, plans, carriers and benefits; add and update carriers, plans, subscribers, coverage and benefits, and add commlogs; read a patient's Imaging documents, such as a scanned insurance card (read-only, #147). follow up claims: read them, change a claim's note, put a sent claim back to Unsent (#158). Never deletes; never sends claims; no payments or ledger (issue #54).",
    // Writes: INSURANCE_WRITES below, tested live on test patient 8133 with the write tools (2026-12-01, #56).
    allow: [
      { methods: ["GET"], paths: [...READ_PATIENT, "/carriers", "/carriers/*", "/covcats", "/procedurecodes", "/commlogs", "/insplans", "/insplans/*", "/inssubs", "/inssubs/*", "/patplans", "/benefits", "/benefits/*", "/codegroups", "/definitions"] },
    ],
    reports: ["insurance_coverage", "insurance_benefits", "insurance_verified", "insurance_verify_dates", "insurance_plan_usage", "insurance_remaining", "xray_history", "frequency_history", "patient_treatment_plan", "daysheet", "claims_followup", "claim_detail", "preauths"],
    // Read a patient's scanned insurance card from Imaging (#147): list, then one file. Read-only.
    // The claim note, and a sent claim back to Unsent (#158). Never sends, never money.
    actions: ["documents_list", "document_file", "claim_set_note", "claim_mark_resend"],
    maxBodyBytes: 64 * 1024,
  },
  lab: {
    description: "Lab Tracker: read lab cases, labs, turnarounds and the linked appointment; create and update lab cases.",
    allow: [
      { methods: ["GET"], paths: [...READ_PATIENT, "/labcases", "/labcases/*", "/laboratories", "/laboratories/*", "/labturnarounds", "/labturnarounds/*", "/appointments", "/appointments/*", "/providers"] },
      { methods: ["POST"], paths: ["/labcases"] },
      { methods: ["PUT"], paths: ["/labcases/*"] },
    ],
    reports: ["lab_cases_open", "lab_turnaround", "lab_cases_for_sync"],
    actions: ["lab_sync_keys", "lab_ready_note"],
  },
  numbers: {
    description: "Practice Numbers: production, collections and A/R reports only.",
    allow: [{ methods: ["GET"], paths: ["/providers"] }],
    reports: [
      "production_by_provider",
      "production_by_day",
      "production_by_month",
      "production_by_code",
      "procedure_counts",
      "adjustments_by_provider",
      "writeoffs_by_provider",
      "patient_payments_by_provider",
      "insurance_payments_by_provider",
      "collections_by_month",
      "scheduled_production",
      "new_patients",
      "ar_aging",
      "ar_aging_totals",
      "outstanding_claims",
      "unsent_claims",
      "daysheet_goals",
      "goals_by_day",
      "staff_hours",
      "staff_hours_by_employee",
      "case_acceptance",
      "net_production_by_month",
      "hygiene_exams",
      "new_patients_by_source",
      "visit_counts",
      "new_patients_by_month",
      "new_patient_retention",
      "new_patients_by_provider",
      "new_patient_acceptance",
      "patients_seen",
      "patient_flow",
      "recall_totals",
      "reappointment_rate",
      "daily_wins",
    ],
  },
};

/**
 * Insurance's writes (issue #54): exactly these, never DELETE, no claims, payments or
 * ledger. Tested live on test patient 8133 (2026-12-01).
 */
const INSURANCE_WRITES = [
  { methods: ["POST"], paths: ["/carriers", "/insplans", "/inssubs", "/patplans", "/benefits", "/commlogs"] },
  { methods: ["PUT"], paths: ["/carriers/*", "/insplans/*", "/inssubs/*", "/patplans/*", "/benefits/*", "/insverifies"] },
];

PRESETS.insurance.allow.push(...INSURANCE_WRITES);

/**
 * General presets for anyone's own app (the Windows install, README "Use it from your own
 * app"): readonly = read everything the modules can read, and every report; reports = only
 * the reports (totals and lists from SQL), no direct Open Dental API reads.
 */
const MODULE_PRESET_NAMES = Object.keys(PRESETS);
PRESETS.readonly = {
  description: "Read only: everything the office modules can read (patients, schedule, chart, insurance, lab cases) and every report. Never writes.",
  allow: MODULE_PRESET_NAMES.flatMap((k) => PRESETS[k].allow)
    .filter((r) => r.methods.includes("GET"))
    .map((r) => ({ methods: ["GET"], paths: r.paths })),
  reports: ["*"],
};
PRESETS.reports = {
  description: "Reports only: every report (production, schedule, patients, insurance, ...), no direct Open Dental reads or writes.",
  allow: [],
  reports: ["*"],
};

/** Everything every module may do (local development only). */
PRESETS.dev = {
  description: "Local development only: everything the modules can do.",
  allow: [
    ...Object.entries(PRESETS)
      .filter(([k]) => MODULE_PRESET_NAMES.includes(k))
      .flatMap(([, p]) => p.allow),
    ...INSURANCE_WRITES,
  ],
  reports: ["*"],
};

/** Config entry for an app from a preset. */
function presetApp(name, preset, keyHash) {
  const p = PRESETS[preset];
  if (!p) throw new Error(`Unknown preset "${preset}". Use one of: ${Object.keys(PRESETS).join(", ")}`);
  return {
    name,
    keyHash,
    allow: p.allow,
    reports: p.reports,
    ...(p.maxBodyBytes ? { maxBodyBytes: p.maxBodyBytes } : {}),
    ...(p.actions ? { actions: p.actions } : {}),
    ...(p.maxRows ? { maxRows: p.maxRows } : {}),
    ...(p.patientNames ? { patientNames: p.patientNames } : {}),
  };
}

module.exports = { PRESETS, presetApp, INSURANCE_WRITES };
