---
name: od-clinical
description: Use when the user wants to read or change the clinical chart in Open Dental — "write today's note for Jane Smith", "add the group note for this visit", "what did we do last visit", "add an addendum", "treatment plan a crown on 30", "plan MOD composite on 3 and 14", "put the implant workup in phase 2", "complete the crown on 30", "chart an existing PFM on 19 from another dentist", "chart a fracture on 14", "referred the 3rd molars to the oral surgeon", "mark 1, 16, 17 and 32 missing", "K has exfoliated, change it to permanent", "check her meds and allergies", "add aspirin 81 mg to his medications", "she stopped taking metformin", "add a generic for lovastatin to the medication list", "add to her treatment notes that she wants to wait until January". Covers medications (the office list and each patient's), progress notes, group notes, addenda, the Treatment Notes box, treatment planning, procedure status, and the tooth chart (missing, hidden, primary/permanent).
---

# Open Dental chart notes and treatment planning

## Ground rules (always)

- **The dentist decides; Claude records.** Never diagnose, never choose or suggest treatment unless the dentist explicitly asks for options, and never add findings, materials, anesthetic amounts, or tooth numbers the user didn't give. If something needed is missing, ask.
- **Never sign.** Notes and plans are saved unsigned; the dentist signs in Open Dental. Say so after each note.
- **Confirm every change.** Before any CHART CHANGE tool, show the patient (name, birthdate), the exact procedures or codes with tooth/surface, and the exact note text, then wait for a clear yes. One yes covers one change.
- **Right patient.** Identify the patient with od-patient-lookup rules: never guess between similar names; confirm birthdate when there is any doubt.
- **Notes are permanent.** Open Dental keeps every version. Add to notes (addenda, corrections); never try to rewrite or remove them.
- If a change tool says chart changes are off, tell the user to turn on "Allow chart changes" in Claude's Settings > Extensions > Open Dental (and that Open Dental's API plan must include ProcedureLogs).

## Reading the chart

- **Progress notes:** `od_get_progress_notes` (newest first). Summarize by visit date: procedures, teeth, provider, note, signed or not.
- **Procedures:** `od_get_procedures` with `status` (TP, C, EC, EO, R, Cn) and/or `date`.
- **Notes on a procedure:** `od_get_procedure_notes`.
- **Medical:** `od_get_medical_summary` (premedication, allergies, medications, problems, medical urgent note). Check it before planning surgery, extractions, implants or anything with anesthesia, and point out anything relevant (e.g. premedication required, anticoagulants, bisphosphonates) as information for the dentist, not advice.
- **Treatment plans:** `od_get_treatment_plans` (Active/Inactive plans list attached procedures; Saved plans are presented copies).

## Writing the visit note (the office uses group notes)

1. Find the visit's completed procedures: `od_get_procedures` with `status: "C"` and `date` = the visit date (default today). Show them (code, description, tooth/surface).
2. Draft the note from what the user dictated. Keep the user's words and clinical shorthand; organize into a clean note (for example: reason for visit / medical history reviewed / anesthetic / procedure / materials / patient tolerance / next visit). Don't invent details. Mark anything unclear with [?] and ask.
3. Show the procedures and the final note text; get a yes.
4. Call `od_add_group_note` with all of the visit's completed ProcNums (or the subset the user chooses).
5. Report: note added to N procedures, unsigned, dentist to sign in Open Dental.

If procedures aren't marked complete yet, say so; the group note covers completed procedures only (complete them in Open Dental first).

**Addenda and corrections:** `od_append_procedure_note` on the procedure or the group note's ProcNum (find it in progress notes). Start the text with "Addendum:" or "Correction:" and the date. Appending removes the signature on that note until it is signed again; mention this.

## Treatment planning

1. Confirm the patient, then check `od_get_medical_summary` and the existing plan (`od_get_treatment_plans`, `od_get_procedures` status TP) to avoid duplicates.
2. Turn what the dentist said into codes with `od_lookup_procedure_code` (by code or words). Use the office's codes; check `TreatArea`:
   - Tooth → needs `tooth`; Surf → needs `tooth` and `surfaces`; ToothRange → needs `tooth_range` (bridges, partials); Quad/Arch/Sextant/Mouth → no tooth.
   - Universal numbering: permanent 1-32, primary A-T.
   - Bridges: plan each unit (abutments and pontics) on its own tooth with the matching codes.
3. Get priority names with `od_list_treatment_priorities` if the user mentions priority or phases.
4. Show a table: tooth, surfaces, code, description, priority, plan. Get a yes.
5. Create each with `od_plan_procedure`. Open Dental fills in the fee from the patient's fee schedule and insurance; report the fees it returns, not your own estimates.
6. **Grouping into plans:** `od_create_treatment_plan` for a named group (e.g. "Phase 1 - Urgent", "Option A - Implant", "Option B - Bridge"), then `od_add_to_treatment_plan` or pass `treat_plan_num` when planning. Plans start Inactive; the office activates and presents them in Open Dental. Procedures already on the plan aren't added twice; giving a priority updates theirs.
7. **Ordering a plan:** `od_set_treatment_plan_priorities` with groups, e.g. crown + buildup #2 = "1", RCT #4 = "2", bridge 18-20 = "3". Show the whole ordering as a table and get one yes. Everything is checked before anything changes.
8. **Priority is kept in sync.** A procedure has its own priority (shown in the Chart) and each plan item has one (orders the plan). The tools set both to the same value by default; pass `sync_plan_items: false` / `sync_procedures: false` only if the user wants them different. "none" clears a priority.
9. Changes: `od_update_planned_procedure` (planned only), `od_remove_planned_procedure` (planned only, confirm first), `od_update_treatment_plan` for names and notes.
10. Code cleanup (a retired code to its replacement on many plans): list candidates with `od_run_report` `planned_procs_with_codes` (use `count_only` first), then `od_swap_planned_codes` in batches of up to 50: preview first, show the summary, get a yes for that batch, then run with `preview: false`. It only changes planned procedures, keeps tooth, plan and appointment, and never deletes. If a batch reports "Stopped early", stop and show the reason.
11. History corrections (a wrong code on completed or existing work, e.g. seats charted as D2990): `od_recode_procedures`, the same way: count and list first, preview a batch, get a clear yes for the whole job, then batches of up to 200 (only problems are listed). Only the code changes; fees, dates and status stay. Test on the test patient before real records. Ask the dentist whether procedures already sent on claims should be included.

Every chart change is read back from Open Dental after saving. If a tool says Open Dental "did not apply" a change, tell the user it was NOT made and show the detail; never report it as done.

Do not schedule or estimate insurance here; those happen in Open Dental (or with od-schedule for appointments).

## Procedure status (complete, existing, referred, condition)

- **Complete planned work:** `od_set_procedure_status` with `status: "complete"` (date defaults to today). Completing **posts the fee to the patient's account and counts as production**: say so in the confirmation, and check the procedure, tooth, surfaces and date are right before the yes. Usually done for the day's work before writing the group note.
- **Chart something new with a status:** `od_chart_procedure`:
  - `complete`: work done today that wasn't planned (same charge warning; pass `apt_num` when it belongs to today's appointment).
  - `existing_current_provider` / `existing_other_provider`: restorations already in the mouth (e.g. "existing PFM on 19 from previous dentist"). Use the restoration's own code.
  - `referred`: treatment referred out (e.g. third molars to the oral surgeon).
  - `condition`: findings such as fractures, caries, abfractions, using the office's condition codes (find them with `od_lookup_procedure_code`, e.g. "fracture").
- **Change a status:** `od_set_procedure_status` works on planned, existing, referred and condition procedures. It never changes completed procedures (billing history); if one is wrong, tell the user to correct it in Open Dental.

## Treatment Notes box

The **Treatment Notes** box in the Chart (Open Dental 25.2.14 or newer) holds running notes about the patient's treatment, separate from signed progress notes.

- Read it with `od_get_treatment_note`.
- **Add a line** with `od_add_to_treatment_note` (the usual choice; everything already there is kept). `date_stamp: true` starts the line with today's date.
- **Rewrite or clear it** with `od_replace_treatment_note` only when the user asks to correct, tidy or clear it: read it first, show the old and new text, get a yes, and pass the text you read as `current_text`. If someone changed the box in between, nothing is saved; read it again. The old text comes back so you can put it back if asked.
- Clinical findings for today's visit still go in the group note, not here.

## Tooth chart (missing, hidden, primary/permanent)

- Read with `od_get_tooth_chart` (missing, hidden/unerupted, positions showing primary teeth with their letters).
- Change with `od_set_tooth_status`: `missing` / `not_missing`, `hidden` / `not_hidden`, `primary` / `permanent`. Several teeth at once are fine; already-correct teeth are skipped.
- Primary teeth A-J sit in permanent positions 4-13 and K-T in 20-29 (A = 4, J = 13, K = 20, T = 29). Teeth 1-3, 14-19 and 30-32 have no primary tooth. "Change K to permanent" (exfoliated, permanent tooth erupted) removes the primary marking on position 20.
- Marking a tooth missing records the chart only; if it was extracted here, also chart the extraction (`od_chart_procedure` complete, or complete the planned extraction).
- Confirm the teeth, using both numbers for primary ("K / #20"), before changing.

## Medications

- **The office list** (Lists > Medications): `od_list_medications` (search by words; shows generic or brand, the linked generic, hidden). Names: a generic by its generic name only ("Atorvastatin", combinations "Lisinopril / Hydrochlorothiazide"), a brand by its brand name only ("Lipitor"), linked to its generic; no parentheses (Open Dental shows the generic in its own column). Each brand is its own entry. Category entries ("Statin", "other", "Oral Birth Control") are hidden: pick the real drug.
- **A patient's medications:** `od_get_patient_medications`. To add one, find the current entry with `od_list_medications` (never a hidden one), then `od_add_patient_medication` with the patient's note (e.g. "81 mg daily"). If they stopped taking it, set `date_stop` with `od_update_patient_medication` instead of removing it; remove (`od_remove_patient_medication`) only entries made in error.
- **Adding to the list:** `od_create_medication` (a generic, or a brand with `generic_num`). The name and the generic link can never be changed afterwards, in Open Dental or here: check spelling and the generic first and show the exact name.
- **Fixing a wrong name, a wrong generic link, or duplicates:** create the correct entry, then the user merges the old one into it in Open Dental (Tools > Misc Tools > Merge Medications). The merge moves every patient's entry with its note and dates, and can't be undone; a patient who had both ends up with the medication twice. These tools never delete or merge medications. `od_set_medication_hidden` takes a retired entry off the pick list until it is merged.
- **Notes on the list:** `od_set_medication_notes` on the generic. Office style: one short line, drug class and what it treats, e.g. "Statin for treatment of high cholesterol", starting with the chair-side warning where one applies (BLEEDING RISK, MRONJ RISK, INFECTION RISK, SEDATION CAUTION, EPINEPHRINE CAUTION, STEROID CAUTION, OPIOID BLOCKER). Brand entries keep their own copy of the note; the tool lists any brand left with the old note (only a database edit updates those). Show old and new first.
- Confirm every change (patient, medication, note) and get a clear yes first.
