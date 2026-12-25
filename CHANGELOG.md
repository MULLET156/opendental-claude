# Changelog

## 0.54.1 — 2026-12-24

- **Fix (#165): front-tooth surfaces.** Since 0.49.0 every facial or incisal surface on a front tooth was sent as B/O, which Open Dental refuses there. Open Dental checks surfaces per tooth, so they are now sent in its letters for that tooth: front teeth (6–11, 22–27; primary C–H, M–R) F and I (B→F, O→I), back teeth B and O (F→B, I→O); class V (5) as V on both. Applies to planning, charting and changing planned procedures (and so the gateway's `plan_change`). The demo now checks surfaces per tooth the same way.

## 0.54.0 — 2026-12-24

For Treatment Planner (the `voice` key):

- Fees on the draft (#162): the key can now read `/fees`, `/patplans`, `/inssubs/*`, `/insplans/*` and `/providers/*` (GET only), so the planner can show the fee Open Dental will use before Confirm.
- New report `dx_by_code` (#163): how often each diagnosis is used with each procedure code (planned or completed in the last `months`, default 24; pairs used at least `min` times, default 3). Counts only, no patients or dates. At TDC: 39 code/diagnosis pairs across 12 codes.

## 0.53.0 — 2026-12-18

Insurance claims follow-up (#158), for the Insurance module (the insurance key):

- New reports: `claims_followup` (sent with no answer after 30 days; received at $0 or short in the last 60 days, with the claim note, reason underpaid, corrected-claim type, attachments and how many procedures have insurer remarks), `claim_detail` (one claim of one patient: each procedure with insurer remarks, its note and the visit's group note, the last time the same code was done, and the last perio chart, BWX, FMX and pano before the visit) and `preauths` (pre-authorizations, last year by default).
- New gateway actions `claim_set_note` (replace a claim's note only if it still says what was read; warns past 80 characters, since e-claims send only that much) and `claim_mark_resend` (a Sent claim with nothing paid goes back to Unsent, so it shows in Send Claims). Neither sends anything or touches money. A received or denied claim is refused: Open Dental's API can't make a corrected (replacement) claim, so that's done in Open Dental.
- Demo Open Dental: GET and PUT /claims/{n}, and demo answers for the three reports.















## 0.52.0 (2026-12-18)

- **`frequency_history`** (#157, Insurance "Eligible now?"): like `xray_history` for BWX, FMX, PANO, PROPHY (D1110, D1120, D4910), EXAM (D0120, D0150, D0180, D0140), FLUORIDE (D1206, D1208), SRP (D4341, D4342) and CBCT (D0367).
  - Pick them with `categories`. Each row has `Dates` (newest first) and the plan's limit and next-covered date; SRP rows also have `ByQuadrant`, the last date per quadrant.
  - `xray_history` now shares its query, so the two can't drift apart. It also gains `Dates`.
  - Insurance and Daysheet keys.
- **`insurance_remaining` gains `CoverageChanged`** (#157): when the primary coverage was last added or changed (plan link, subscriber coverage or plan).
  - At TDC: 1,465 of 2,566 insured active patients were never verified; 213 changed on a later day than their last verification; 199 changed on the same day (the verifying itself), so compare by day.
- **`implants_to_restore`** (#153, Treatment Finder): implants placed 3 years to 3 months ago (D6010/D6013) with no restoration done on that tooth since, nor a hybrid or overdenture on the patient.
  - Shows whether a restoration is planned and its fee. At TDC: 15 implants, 11 with the crown planned ($32,978).
  - Finder key.
- **`unscheduled_treatment` gains `Dx`** (#155): the procedure's diagnosis name; empty when none.
## 0.51.0 (2026-12-17)

- **`autonotes_install` can update** (dental-office-suite#449). With `update: true` it also replaces the text of TDC prompts and TDC Auto Notes already in Open Dental whose text differs from the set Smart Notes sends.
  - Prompts: `PUT /autonotecontrols/{n}`, for ControlType, ControlLabel and ControlOptions. Auto Notes: `PUT /autonotes/{n}`, for MainText.
  - A dry run first (`updateCounts`). Names, folders and non-TDC notes stay, and nothing is deleted.
  - Everything is read back.
- **`office.json`** (dental-office-suite#460, for #436: tooth numbers follow Open Dental). Next to `providers.json` in the gateway's shared folder, `{updatedAt, teeth: "universal" | "fdi" | "haderup" | "palmer"}`, read from Open Dental's `UseInternationalToothNumbers`.
  - Written at start and hourly with the providers. Left as it was when Open Dental doesn't answer.
- **Updates get through GitHub's rate limit.** The office's gateways and connectors share GitHub's 60 API checks an hour per internet address; the office connector saw "GitHub answered 403" on 2026-12-16 and 12-17.
  - On a 403 or 429, the connector's self-update and the gateway runner read the latest version from the release page instead, and download from its usual links (`UPDATE_WEB` for tests).
  - The checksum check is unchanged. The runner's part arrives with the next gateway image.
## 0.50.0 (2026-12-16)

- **New connector tool `od_remove_duplicate_fees`** (Ryan, 2026-12-16). At TDC the May and June fee updates were imported as new entries instead of replacing the old ones, so UCR_26Q3 and DELTA_26Q3 listed about 750 codes twice each. Open Dental charges the newest copy.
  - For one fee schedule, the tool keeps the newest entry of each code/provider/clinic and deletes the older copies.
  - A dry run by default. Deleting needs `confirm: true` and is capped at 2000.
  - It reads the schedule back afterwards. Codes listed once and other schedules are never touched.
  - Needs "Allow chart changes".
- Demo Open Dental: `DELETE /fees/{n}`.
## 0.49.0 (2026-12-16)

- **Surfaces Open Dental accepts** (#151, from Treatment Planner's test on PatNum 8133):
  - **Front teeth:** F, I and 5 are sent as B, O and V. Open Dental's API answers 400 for F and I, though its chart shows them.
  - **Arch, quadrant and sextant codes:** `od_plan_procedure`, `od_chart_procedure` and `od_update_planned_procedure` (and the gateway's `plan_change`) take `surfaces` as U/L (or upper/lower, max/mand), UR/UL/LR/LL (or "upper right" …) or 1–6. This covers partials, dentures and quadrant SRP. Which one applies comes from the code's treatment area in Open Dental, and a wrong or missing one is refused before writing.
- Demo Open Dental: D2330, D5225, D5110 and an invented sextant code, and Open Dental's Surf rule for each treatment area.
## 0.48.2 (2026-12-16)

- Fix: the connector's **`od_append_procedure_note` on a group note** failed, because Open Dental refuses `POST /procnotes` on a group note ("Procedure is for a GroupNote procedure"), as seen live on 2026-12-13. It now saves through `PUT /procedurelogs/{n}/GroupNote` (appending, unsigned).
  - With "Procedure Group Notes aggregate" on, it first refuses when a procedure in the group has a note of its own, because Open Dental would put that text in front, as for `sign_note`.
  - Ordinary procedure notes are unchanged.
## 0.48.1 (2026-12-16)

- `documents_list` and `document_file` also answer **`DateTStamp`**, when the document was last changed in Open Dental, beside `DateCreated` (when it was saved). Insurance shows how old a card picture is (#147).
## 0.48.0 (2026-12-16)

- **Insurance reads a scanned insurance card from Open Dental Imaging** (#147; Ryan, 2026-12-15/16). Two read-only gateway actions for the insurance key:
  - **`documents_list`** `{PatNum, folder?}`: the patient's Imaging documents (for example the **Insurance** folder), newest first, with type and size.
  - **`document_file`** `{PatNum, DocNum}`: one picture or PDF (at most 8 MB) as base64.
    - Open Dental's API can't hand over a file, so it's read from the office's A to Z images folder, given to the gateway **read-only** as the new setting `OD_IMAGES_DIR`.
    - Only the named patient's own document, found from Open Dental's own records (document → patient → image folder), never a path from the caller. Nothing is written, and file contents are never logged.
- New setting **`OD_IMAGES_DIR`**: TrueNAS mounts `\\OPENDENTAL\OpenDentImages` read-only (docs/truenas.md). The Windows install offers it as `IMAGES_FOLDER` in `settings.txt`.
- Demo Open Dental: Imaging folders, a few invented documents and files (a drawn card picture and a one-page PDF) for testing.
## 0.47.0 (2026-12-15)

- **Gateway action `edit_note`** for Smart Notes (dental-office-suite#285; Ryan, 2026-12-14: "WE NEED TO BE ABLE TO go back in and edit the note after we complete it").
  - Saves a new version of the note on a completed procedure or group note, the way Open Dental edits; earlier versions stay in its note history.
  - The new version is always **unsigned**, even when the old one was signed: the answer says `wasSigned` and "the provider signs it again". It never signs.
  - Refused before writing: another patient's procedure, work that isn't complete, a note that changed since it was shown (`shownNote`), the same text again.
  - Group notes go through `PUT /procedurelogs/{n}/GroupNote` with `isSigned: "false"`, and the same "Procedure Group Notes aggregate" check as `sign_note`. Every edit is read back.
## 0.46.0 (2026-12-14)

- **`plan_change`: the fee follows the code, and procedures completed today can change** (Ryan, 2026-12-14: "make fee follow the code also allow changes even if marked complete", #142).
  - **Fee:** when the code changes, the fee is set from the fee schedule Open Dental uses: the patient's own, else the primary insurance plan's, else the procedure's provider's. If a code is in a schedule twice, the newest entry wins, which is what TDC's Open Dental picked live. The answer has `fee: {feeSched, from, amount}`. If a schedule has no fee for the new code, the fee stays as it was and the answer says so. Open Dental's API doesn't reprice by itself.
  - **Completed today:** a procedure completed today that is on no claim and has no insurance payment, payment or adjustment may change surfaces/code or be removed. Anything else gets a 403 with the reason ("…is on an insurance claim: change it in Open Dental"). The API won't change a completed procedure's code or surfaces, so it is set back to planned, changed, and set complete again on the same date. If a step fails, its status is put back. Status, date, tooth, code and fee are read back.
- Demo Open Dental: fee schedules and `GET /fees`, `/claimprocs`, `/adjustments` and `/paysplits`. Like Open Dental, completed procedures keep their code and surfaces on `PUT`, a code change keeps the old fee, and completed procedures not on a claim, payment or adjustment can be deleted.
## 0.45.0 (2026-12-14)

- **Gateway action `plan_change`** for Smart Notes (#142; Ryan, 2026-12-14: "add, subtract surfaces on plan or remove buildup" while writing the note).
  - One **treatment-planned** procedure of the named patient: change only its surfaces and/or code (MO D2392 → MOD D2393), or remove it (a planned D2950 buildup that wasn't needed).
  - Completed work is refused ("change it in Open Dental"). Tooth, priority, provider and everything else stay. Each change is read back.
  - Uses the connector's own `od_update_planned_procedure` / `od_remove_planned_procedure` checks. Notes key only; its pass-through still can't change procedures.
## 0.44.3 (2026-12-14)

- **`sign_note` on a group note checks the attached procedures first** (dental-office-suite#5). TDC has Open Dental's "Procedure Group Notes aggregate" on, and with it every save of a group note through the API puts the attached procedures' current notes in front of the text sent. In the live test, a procedure note written after the group note was made ended up in the signed text. Now:
  - if an attached procedure has a note of its own, signing is refused before anything is written ("sign this one in Open Dental");
  - offices with "aggregate" off are not affected (read from `GET /preferences`);
  - the read-back check (signed text = shown text + the signing line) stays.
- Demo Open Dental: group notes remember their procedures (`ProcNums` in `GET /procedurelogs/GroupNotes`), "aggregate" is on like TDC's, and `GET /preferences` answers.
## 0.44.2 (2026-12-14)

- `autonotes_install` refuses a prompt name with anything but letters, numbers, underscores and spaces **before** writing anything. That is Open Dental's rule: the first live install stopped at "TDC Post-op Check" after 96 prompts (#138). Running it again with the fixed names adds only what is missing.
## 0.44.1 (2026-12-14)

- `autonotes_install` puts Auto Notes into a folder **already in Open Dental under any name**, such as the office's "Smart Notes" folder (Ryan, 2026-12-14, #138). It only references that folder; it never makes or renames one. A folder it would make still has to start with "TDC ", and a folder name that is in neither form is refused before anything is written.
## 0.44.0 (2026-12-13)

- **Gateway action `autonotes_install`** for Smart Notes (#138; Ryan, 2026-12-13). It puts the office's reviewed "TDC …" Auto Notes into Open Dental through its API (`POST /definitions` for the folders, `/autonotecontrols`, `/autonotes`).
  - A **dry run** by default: it reads Open Dental and answers what it would create.
  - Adds only what's missing, in order: folders, prompts, Auto Notes. It never changes or deletes anything; a name that's already there is reported as `same` or `differs` and left alone.
  - Refuses names that don't start with "TDC ", unknown prompt types, options missing, duplicates, and Auto Notes whose `[Prompt:"…"]` isn't there. Reads everything back afterwards. Running it again only adds what's still missing.
  - Notes key only. The pass-through still can't write Auto Notes.
- Demo Open Dental: Auto Notes, prompts and Auto Note folders can be added (no delete, like Open Dental).

## 0.43.4 (2026-12-13)

- **Office Tasks' new module id `tasks` needs no gateway key**, like `supply` and the old `maintenance`. Without this, switching Office Tasks on would have listed it under "no gateway preset" in Settings → Status. The installer added the `tasks` module today.

## 0.43.3 (2026-12-13)

- **The office's own procedure codes are found again** (#129). Treatment Planner's crown plans couldn't be confirmed at TDC: "Code N2740 is not in the office's code list". The code list was cut at the gateway's 1,000-row default, and TDC's own N-codes come after row 1,000.
  - The office's reference lists (procedure codes, definitions, Auto Notes, providers, operatories, medications, labs, carriers) are now read whole by any key that may read them, up to 20,000 rows. They're office settings, not patient data. Patient lists keep each key's limit.
  - The code check now refuses to work from a cut-off list ("too_many"), instead of calling a real code unknown.
  - The demo gateway's Open Dental client now reads up to 20,000 rows like the real one, which is why the modules' demo tests never caught this.
- **`recall_overdue` takes `patients`** (ids, up to 500) for a complete answer about a short list (#132; Treatment Finder's "Due for a checkup, treatment waiting").
- **The desktop connector's update error names both versions** (#134) when a download's `version.json` doesn't match its release. Every release from 0.40.3 to 0.43.2 was checked and matches. The office connector downloaded 0.43.0 cleanly and switches when Claude Desktop restarts.

## 0.43.2 (2026-12-13)

- **`sign_note` signs group notes** (dental-office-suite#5). The first live test on PatNum 8133 found that Open Dental refuses `POST /procnotes` on a group note ("Procedure is for a GroupNote procedure"). Nothing was changed.
  - For a `~GRP~` procedure it now writes through `PUT /procedurelogs/{ProcNum}/GroupNote` with the shown text plus the attestation and `isSigned: "true"` (Open Dental 25.2.38 or newer; TDC runs 26.2).
  - It reads the note back, and also checks Open Dental's group-note list, which reports whether the note is signed.
  - Ordinary procedure notes are unchanged.
- **The gateway refuses `isSigned` on any pass-through `PUT`.** On a group note, `isSigned: "false"` clears the signature. No key can make that call today; this keeps it that way.
- **The demo Open Dental works like Open Dental for group notes:** it refuses `POST /procnotes` on them, and answers `PUT /procedurelogs/{n}/GroupNote` and `GET /procedurelogs/GroupNotes`.

## 0.43.1 (2026-12-13)

- **New report `hygiene_exams`** for Practice Numbers (#130): the doctor's exams on hygiene visits, so the hygiene department's share of production can be counted the industry way.
  - It counts completed exams (D0120, D0140, D0145, D0150, D0160, D0170, D0180) charted to a provider who isn't a hygienist, on the same patient and day as a completed hygiene procedure (D1110, D1120, D4341, D4342, D4346, D4355, D4910).
  - Exams and x-rays don't count as the hygiene visit itself. Both code lists can be changed (`exam_codes`, `hygiene_procs`).
  - Per provider, or per month with `by: "month"`: `ExamCount`, `ExamFees`. Totals only. It's in the `numbers` preset.
  - Checked at TDC (counts and totals only): 826 exams, $64,415 in 2026 so far.

## 0.43.0 (2026-12-13)

- **Treatment options as Saved plans** (Ryan, 2026-12-13): Treatment Planner's Option B is kept as a Saved treatment plan (codes, teeth, priorities and fees), Open Dental's own way to show bridge vs implant, with nothing extra on the chart or Active plan. Open Dental's API can't make inactive (TPi) procedures.
  - New tool **`od_save_treatment_plan`**: copy an Active or Inactive plan to an unsigned Saved plan (`POST /treatplans/Saved`), read back with its lines (`/proctps`).
  - New tool **`od_delete_treatment_plan`**: delete an unsigned Saved plan, or an Inactive plan with no planned procedures left on it. Never the Active plan, never a signed plan, never procedures. Used by Treatment Planner's 10-minute Undo and to tidy the temporary plan behind Option B.
- **`voice` preset (Treatment Planner):** may also read `/proctps`, create Saved plans (`POST /treatplans/Saved`) and delete plans (`DELETE /treatplans/*`; the tool's checks above).
- The demo Open Dental answers `POST /treatplans/Saved`, `GET /proctps` and `DELETE /treatplans/{n}`.
## 0.42.2 (2026-12-13)

- **Fixes for 0.42.1's runner change** (#124). 0.42.1 was merged before its Windows check finished, my mistake. That check then failed and hung:
  - **Stopping:** stopping the runner now also stops its Settings watcher, and a stopped runner never starts the gateway again. Before this, a key change seen just after stopping could start the gateway again.
  - **Status:** the `moduleKeysSkipped` status is compared with `status.json` on every pass and written again if a write failed. Windows can refuse to replace a file another program has open.
  - **Restarts:** the runner restarts the gateway one at a time and never starts a second while one runs. An update and a key change at the same moment could start two gateways. The one that couldn't get the port exited at once, and that could get a **good** version marked broken and rolled back, or leave a gateway the runner no longer knew about. This race was there before 0.42.1; the #124 test made it visible on Windows.
  - **Test:** the #124 test also checks that a stopped runner stays stopped.

## 0.42.1 (2026-12-13)

- **New modules get their gateway key with the nightly code update** (#124). The runner used to hand out module keys with the module-id → preset list from its container image, which doesn't update itself. At TDC, Treatment Planner and Smart Notes waited for their keys ("no gateway preset for planner, notes; skipped") until the image was pulled.
  - It now uses that list from the version it runs, the self-updated one, and falls back to the image's own.
  - A switched-on module that still has no preset is listed in the gateway's `status.json` as `moduleKeysSkipped`, for Settings → Status, as well as in the log.
  - **This fix is in the runner, which comes from the image:** an office needs one more image pull to get it, then never again for new presets.

## 0.42.0 (2026-12-12)

- **Smart Notes can sign a visit's note on its provider's tap** (Ryan, 2026-12-12, dental-office-suite#5). New gateway action **`sign_note`**, on the `notes` key only.
  - **Body:** `{PatNum, ProcNum, ProvNum, login, shownNote}`.
  - **What it signs:** only completed work (C or EC), never plans. The asking provider must be the procedure's own provider. The note on file must be exactly the text they were shown, and not signed yet.
  - **What it writes:** the shown text plus "Reviewed and signed by Dr. …, MM/DD/YYYY h:mm AM (Smart Notes, signed in as …)", posted with Open Dental's `isSigned`, then read back as signed.
  - **Why the extra line:** Open Dental's API signs as the program ("Digitally Signed by [API developer]"), so the note itself names the provider, as in Open Dental's own example. Smart Notes keeps the signing record, as Open Dental requires of programs that sign through its API.
- **The gateway refuses `isSigned` in any other write** (pass-through `POST /procnotes`, `/procedurelogs/GroupNote`, …), for every key. Before this, the `voice` and `notes` keys could have signed a note with none of these checks. The connector's own tools still never sign.
- The demo Open Dental signs notes like the API ("Digitally Signed by Demo Developer …") and answers `GET /providers/{ProvNum}`.
## 0.41.2 (2026-12-12)

For the Treatment Finder's ready-made lists and call-list results (#122), read only. On the `finder` key:

- **`planned_from`** (date) on `unscheduled_treatment`, `unscheduled_by_patient`, `unscheduled_totals` and `plan_status`: only treatment planned on or after that day. The Finder sends a year ago (Ryan: most treatment needs to be planned within a year).
- **New report `hygiene_lapsed`:** active patients with at least `min_visits` (3) cleanings in the `years` (3) before the cutoff, none in the last `lapsed_months` (9), and nothing scheduled. One row each: `HygieneVisits`, `LastHygiene`. Cleanings are D1110, D1120, D4346 and D4910 by default (`codes`), not exams.
- **`finder_patients`** has `NextVisitBooked`: the day the next scheduled visit was made. Call lists can mark patients Scheduled by themselves.
- **New report `booked_by_patient`** (`patients`): planned procedures on a scheduled appointment from today on, per patient (`Procedures`, `Total`), with hygiene codes left out. It's for a call list's "$ booked".
- **Checked at TDC** (Saturday night, counts only):
  - 135 patients back-on-hygiene;
  - 283 patients ($713,614) with unscheduled treatment planned in the last year;
  - 426 patients with planned treatment on a future appointment;
  - 666 with a next visit and its booking date.
- **Docs:** the Hostinger Lab Tracker is retired at TDC (dental-office-suite#97). The lab sync stays for other offices.

## 0.41.1 (2026-12-12)

- **`lab_cases_for_sync` has an `Instructions` column** (#119): the case's instructions text, first 2,000 characters. Staff type the case type there ("crown #3 A2 emax"), and the Lab module sorts cases by it. That saves it reading each case one by one.
  - The Hostinger sync still sends only its 12 agreed fields (a test checks this).
  - Checked at TDC (counts only): 33 of 35 cases since September have text, the longest 402 characters.
- **`procedure_buttons` checked on the office Open Dental** (dental-office-suite#6): 156 visible buttons in 13 categories, 9 using auto codes, in Open Dental's order (e.g. "+ Recare": D1110, D0120).

## 0.41.0 (2026-12-12)

The suite moved to one repo, MULLET156/dental-office-suite (Ryan, 2026-12-12). This repo stays the Connector's, and requests now come from there.

- **Surfaces in any order** (dental-office-suite#6, #12). Open Dental saves surfaces in its own order, so a D2392 sent as "DO" is saved as "OD". The read-back check used to call that "not applied", and a caller could write the procedure again.
  - It now compares the same letters in any order.
  - When a check does fail, the error says the procedure exists, and gives its ProcNum (`err.procNum`) so it's fixed, not written twice.
  - The test fake and the demo Open Dental now save surfaces in Open Dental's order too.
- **New report `procedure_buttons`** (dental-office-suite#6, #11): the office's visible procedure buttons from the Chart module, in order: `Category`, `Description`, `Codes` and `AutoCodes` (each with its codes). It's for Treatment Planner's packages and code bundles. Office settings only.
  - It's on the `voice`/`planner` and `notes` keys.
  - The demo has invented buttons, including one in a hidden category.
- **New gateway preset `notes` for Smart Notes** (module id `notes` or `smart-notes`): reads the chart, today's schedule, plans and notes, and writes only the visit's group note and added procedure notes. It never plans, charts procedures or signs.
  - Demo test key `odg_test_notes_key_0008`.
  - The Windows install lists the preset too.

## 0.40.3 (2026-12-12)

- **Module id `planner`** (and `treatment-planner`): Voice Charting is now Treatment Planner in the Dental Office Suite (MULLET156/dental-office-suite). It gets the same `voice` preset and its own key when the Dashboard switches it on. `voice` keeps working.

## 0.40.2 (2026-12-12)

For Practice Numbers' "Practice health" scorecard (#111), totals only:

- **New report `net_production_by_month`** (`from`/`to`, at most 36 months): `Month`, `Gross`, `Adjustments`, `WriteOffs` (procedure date, as `writeoffs_by_provider`) and `Net`, with a row for every month. It's in the `numbers` preset.
- **`case_acceptance`** has two new options:
  - `min_amount`: only patients whose plan total in the range is at least this, e.g. 1500;
  - `by: "month"`: one row per month planned, with `Month` instead of provider.
- **`reappointment_rate`** has `by: "month"` (one row per month of hygiene visits).
- Demo answers and tests for all three; the months add up to the totals.
- Checked live at TDC (Saturday night, totals only, Sep–Nov 2026): all three run.
- **Docs:** from home the office is reached at `remote.toledodentalcare.app` (the server's Tailscale address, no subnet route), per CONTRACT 2026-12-11.

## 0.40.1 (2026-12-11)

- `od_recode_procedures` and `od_swap_planned_codes` take up to 200 procedures per call. Over 50, the answer lists only the procedures that weren't changed as asked (plus three examples) and counts the rest, so a job of thousands of records fits in a few dozen calls.

## 0.40.0 (2026-12-11)

- **New tool `od_recode_procedures`** for correcting codes in chart history, e.g. years of crown seats charted with D2990 (now the ADA's resin infiltration code) changed to the office seat code N2740.
  - Works on treatment-planned, completed and existing (EC/EO) procedures; never on deleted, referred or condition records.
  - Only the code changes. Patient, status, date, tooth, surfaces, provider, appointment and fee are read back after every write; fees can't be set here.
  - Preview by default, up to 50 per call.
- **`od_swap_planned_codes`:**
  - Reloads the code list on every call, so a treatment area changed in Open Dental is seen at once.
  - The 0.39.2 change that treated whole-mouth and no-area codes as the same is taken back: Open Dental refuses that change, so the tool now says so up front.
  - Same code with a `fee` changes only the fee of planned procedures.

## 0.39.2 (2026-12-11)

- **`od_swap_planned_codes` handles the rest of the code cleanup.**
  - Codes charted for the whole mouth and codes with no treatment area now swap with each other (e.g. D6010.1 → N6010, D9998 → N9998, chart → N0012). Neither takes a tooth. Tooth, surface and range codes still only swap with their own kind.
  - New optional `fee`: sets that fee on every changed procedure instead of keeping the old one, for codes whose fee should change with the code (e.g. D0364 → D0367). The fee is read back like the code.

## 0.39.1 (2026-12-10)

- **Connector updates stop marking good versions broken.** On Ryan's computer 0.39.0 was skipped as "it didn't work here", but it starts fine (checked with that computer's 0.37.1 launcher on Node 22 and 24). Claude Desktop starts several copies of the connector at once (the app, each chat, the computer bridge), and three quick starts before the 20-second check counted as two failures.
  - The connector now confirms a new version as soon as Claude has its tool list. This works with launchers already installed, so 0.39.1 can install itself on computers still on an older launcher.
  - Launchers from this version on only count a start as failed if that copy died before it was confirmed; copies still running don't count, and it takes three failures.

## 0.39.0 (2026-12-10)

- **New tool `od_swap_planned_codes`** for code cleanup after the procedure-button redesign. It changes treatment-planned procedures from a retired code to its replacement (e.g. D9981 → N2740) in place, so tooth, surfaces, date, priority, provider, treatment plans and appointment all stay.
  - Treatment-planned only; completed work is never touched and nothing is deleted.
  - Both codes must have the same treatment area.
  - Up to 50 per call, preview by default, every write read back. A problem with Open Dental stops the batch; a procedure with the wrong status or code is skipped with the reason.
  - Needs "Allow chart changes".
  - Open Dental keeps a procedure's fee when its code changes; the results show the fee before and after and say how many had a fee.
  - Checked live first on test patient 8133 with the existing code-change path: a planned D2950 on an appointment changed to D2954 in place, kept its tooth and appointment, and the appointment's description updated; the fee stayed. Then removed.
- **New report `planned_procs_with_codes`**: treatment-planned procedures with given codes, filtered by date and appointment (future, none, other), with the other planned codes and the codes completed on the same tooth since then. `count_only` gives totals per code. Numbers and codes only.

## 0.38.4 (2026-12-07)

- **`lab_cases_for_sync` has a `Cancelled` column** (#105): 1 when the case's instructions start with "CANCELLED", otherwise 0. The Lab module and staff mark cancelled cases that way, because Open Dental never deletes a lab case. The Lab module can now hide cases cancelled anywhere, not just the ones it cancelled itself. The report carries no instructions text. Checked at TDC on test patient 8133: 3 cases, 3 cancelled.
- Test fix: the Daysheet columns test now uses the demo's fixed day. The real date failed on weekends and once past the demo's appointments.

## 0.38.3 (2026-12-05)

- **Treatment Finder lists aren't cut at 1,000 rows** (#101). A key's own `maxRows` now sets its limit, even above the gateway-wide default. The `finder` preset's 5,000 from #85 now takes effect. Keys without one keep the default; nothing goes above 20,000.
- **New report `recall_for_patients`** for the Daysheet (#102):
  - For one day's patients (up to 500), each patient's soonest hygiene recall (Prophy, Child Prophy, Perio) and first scheduled visit after that day. A recall due with no next visit means the patient is leaving without the next visit booked.
  - It's in the `daysheet` preset.
  - Checked live at TDC (counts only): Wednesday 12/2, 1 of 15 patients left unbooked.
- **New gateway action `lab_ready_note`** for the Lab module (#100). It puts "Lab case ready to deliver (lab)" on a checked case's seat appointment once, and reads it back.
  - It refuses a case that isn't the patient's, isn't checked, or isn't linked to that appointment.
  - It refuses an appointment that isn't the patient's, isn't scheduled, or is in the past.
  - Live-tested on test patient 8133 before merging (test appointment 70900, since broken).

## 0.38.2 (2026-12-05)

- **`patient_flow` takes the 36 months it promises** (#99). It used to fail with "Query is too long" past about 9 months, because each month repeated the whole query. It is now one short query (about 3,000 characters for 3 years). Checked live at TDC after hours: same counts as before for the months both could run, and 13 months now work.
- New test: every report with a date range stays under the 20,000-character query limit for 3 years.
- **Lab module hand-over** (#100, TDC-Lab-Tracker phase 6):
  - The `lab` preset may run `lab_cases_for_sync`. It lists open cases plus cases checked in the last 30 days, with the provider, for the board.
  - New gateway action **`lab_sync_keys`** for the `lab` key. It turns up to 2,000 of the Hostinger tracker's case keys (`od-…`) into LabCaseNums for the one-time import. The lab sync secret stays in the gateway; the action is read only.
  - New report `lab_case_numbers`: numbers only, used by that action.
  - `docs/lab-tracker-sync.md` has the switch-day steps.
- Test fix: the Daysheet columns test used today's date and failed on weekends (the demo has no weekend appointments). It now uses the latest clinic day.

## 0.38.1 — 2026-12-04

The Windows install keeps step with the gateway (Ryan: "Let's have the Windows install… keep updating to line up with the gateway changes").

- **Fix: running Setup again dropped settings it didn't know**, such as `OD_TIMEOUT_MS` or `OD_CONCURRENCY` in `data\.env`. It now keeps every setting already there.
- **Advanced settings** are documented in the Windows guide: `OD_TIMEOUT_MS`, `OD_CONCURRENCY`, `OD_MIN_INTERVAL_MS`, `OD_API_PLAN`, `GATEWAY_PORT`, `GATEWAY_HOST`.
- **A test keeps it that way.** It fails if the gateway gains a preset or a setting that Setup, `settings.txt`, the README's preset table or the Windows guide doesn't offer or explain.
- `CLAUDE.md`: gateway changes update the Windows install in the same pull request.
- **README: "Which part do I need?"** at the top. It shows that asking Claude about Open Dental needs only the connector, with no gateway or suite, and when the gateway or the Dental Office Suite is needed.
- **README step 3B: Claude Code and your own Claude agents.**
  - The connector runs as a standard MCP server from a copy of this repository, with no dependencies.
  - It covers `claude mcp add` (keys kept in your own settings), the skills plugin from this repo's marketplace, and a `.mcp.json` / Agent SDK example.
  - It lists the settings as environment variables, and advises leaving changes off for unattended agents.
  - Checked by starting it the documented way against the demo Open Dental: 56 tools, and the connection check answers.

## 0.38.0 — 2026-12-04

**A Windows install for any office** (Ryan: "users should be able to install the Open Dental Claude connector on a Windows-based server… listed as a Windows install option versus our Docker/TrueNAS install"). The Windows gateway Setup was built for TDC's first install (lab tracker first, apps by hand). Now it's a general install:

- **Setup makes app keys.** `APPS=my-dashboard:readonly, month-end:reports` in `settings.txt` (or answer Setup's questions) gives each program its own key with a preset's permissions.
  - Each new key is shown once and saved in `C:\OpenDentalGateway\data\NEW-APP-KEYS.txt` (administrators only) to copy.
  - Only its fingerprint is kept in the config.
  - A name already set up keeps its key; `-name` removes one.
  - Before, an office without the lab tracker got "Nothing for the gateway to do yet" and no gateway.
- **Two general presets:** `readonly` (read everything the modules can read, every report, never writes) and `reports` (reports only).
- **`ALLOW_NETWORK=yes`** lets office computers reach it: it listens on the network and Setup opens port 8787 in Windows Firewall for domain and private networks only. Uninstall removes the rule.
- **Apps follow their preset after updates.** Apps that name a preset (Setup's, and `cli.js new-key --preset`) get the preset's current permissions each time the gateway starts, as module keys do (0.36.1).
- **The lab sync is clearly optional.** It's for the TDC Lab Tracker only, and is off in the template (`LAB_SYNC=no`). The outdated `STAGE` setting left the template; the gateway tells demo from real by itself.
- **README:** step 4 now offers the app gateway with three install options: A. Windows server (Setup.cmd), B. Docker (Linux, NAS, TrueNAS; TDC's Dental Office Suite), C. by hand. It includes the presets and how an app calls it. `docs/install-gateway-windows.md` and the zip's README.txt are rewritten to match, with troubleshooting for app keys and network access.

## 0.37.3 — 2026-12-04

Six reports for Practice Numbers' Patients tab (#95, Ryan, 2026-12-04), counts and totals only, never names. Each has a demo answer, was checked on TDC's Open Dental (office closed), and the Practice Numbers key may run it. A new patient = first visit in the range, not deleted.

- **`new_patients_by_month`:** Month × Source (the same source rules as `new_patients_by_source`). TDC, Dec 2025–Nov 2026: 125 new patients, 4–23 a month.
- **`new_patient_retention`** (`months`, default 6): new patients; returned for hygiene; returned at all; booked now; and those whose window hasn't ended yet. Rates are also given among patients whose window has ended (`Eligible`). TDC: 125 new; of the 77 whose 6 months are up, 41 came back and 14 for hygiene; 53 are booked now.
- **`new_patients_by_provider`:** by the provider with the most production on the first-visit day: first-visit production and production since. TDC: Dr. Millet 55 ($124,439), MEGH 44, ELLE 17, 9 with nothing completed that day.
- **`new_patient_acceptance`:** `case_acceptance` for treatment planned in a new patient's first 30 days, office totals. TDC: 103 patients, $375,224 planned, $120,122 completed, $6,755 booked, $248,347 not booked.
- **`patients_seen`:** distinct patients and completed visits for the whole range (visits per patient). TDC 12 months: 928 patients, 2,531 visits.
- **`patient_flow`** (`lapse_months`, default 18; 12 or 24 also work): per month, Active (a visit in the last lapse_months), New, Returned (back after a longer gap), Lost (last visit turned lapse_months old, nothing booked), Net = New + Returned − Lost. Open Dental keeps no history of status changes, so inactivations aren't counted. TDC: 1,119 active; Oct 8 new, 6 returned, 15 lost; Nov 8 / 4 / 14.

## 0.37.2 — 2026-12-04

- **Fix: the connector could say "up to date" while running an old version.** On Ryan's computer, the saved update state named 0.36.0 as "current" though this computer couldn't run it (its folder gone, or not newer than the installed copy). The connector rightly ran its installed 0.33.0, but the update check counted the saved 0.36.0, so 0.34–0.36.0 all looked "up to date". (0.36.4's new status showed it: `current_update: 0.36.0` while running 0.33.0.) Now only versions this computer can actually run count, and saved ones it can't are forgotten at start.

## 0.37.1 — 2026-12-04

- **Fix: RxCui for every medication.** 0.36.5 read the codes with one query, and a query answers at most 500 rows on this connection, so newer entries (e.g. Lipitor at TDC) showed `null`. The codes are now read 400 entries at a time. Found in the live test after the 0.36.5 update.

## 0.37.0 — 2026-12-02

- **Gateway action `plan_xray`** (#78, TDC-Office-Plan #285, approved by Ryan). It is the Dental Daysheet's only write: `POST /v1/actions/plan_xray {"PatNum", "AptNum", "code"}` plans one x-ray on that patient's upcoming scheduled appointment, as treatment planned, so it shows on the visit.
  - The gateway checks everything itself, with the same code as `od_plan_procedure` (tested live on 8133). Codes are limited to the office list `xrayPlanCodes` in the gateway config (default D0272, D0274, D0210), and the same code isn't planned twice.
  - Errors: 403 for a code that isn't allowed or someone else's / past appointment, and 409 if already planned.
  - The audit log says `action:plan_xray` with no patient.
  - Only keys whose preset lists the action may use it (the Daysheet's). The Daysheet key still can't `POST` to Open Dental directly.
- Gateway client: `action(name, body)`.
## 0.36.5 — 2026-12-03

Medication tools follow the cleaned-up TDC medication list (Ryan, 2026-12-03).

- **Plain names.** `od_create_medication` now asks for the generic name alone for a generic ("Atorvastatin", combinations "Lisinopril / Hydrochlorothiazide") and the brand name alone for a brand ("Lipitor", linked to its generic), with no parentheses, because Open Dental shows the generic in its own column. The od-clinical skill says the same, and that category entries ("Statin", "other") are hidden.
- **RxCui shows the real code.** Open Dental's medication list leaves out RxCui, so every entry read as 0. The tools now read the codes from the medication table with a read-only query; if that query isn't allowed, RxCui is `null` (unknown) instead of a wrong 0.
- **Notes.** `od_set_medication_notes` lists brands whose own copy of the note now differs (`brands_with_old_note`); Open Dental's API can't change a brand's note. The office warnings (BLEEDING RISK, MRONJ RISK, INFECTION RISK, SEDATION CAUTION, EPINEPHRINE CAUTION, STEROID CAUTION, OPIOID BLOCKER) are in the tool and skill text.

## 0.36.4 — 2026-12-03

- **The connector's update status explains itself.** On Ryan's computer, the connector said "up to date" for a day while newer versions were out, and nothing showed why. `od_connection_check` now shows:
  - what was compared ("up to date (GitHub's latest is 0.36.4; this computer has 0.36.4)");
  - `latest_on_github`, `current_update`, and `skipped_as_broken` (versions that failed a test start here);
  - `state_problem` when the saved update state couldn't be read or saved (before, it silently started over).

## 0.36.3 — 2026-12-03

Four reports for Practice Numbers (#82, Ryan: "let's do them"). Each has a demo answer and was checked on TDC's Open Dental after hours. The Practice Numbers key may run them.

- **`staff_hours_by_employee`** (from/to): hours per employee from the time clock (same rules as `staff_hours`), with **first name only**, for the owner's labour cost by job title. Staff only, never patients. TDC November: 5 people, 501.6 hours.
- **`case_acceptance`** (from/to, optional providers): treatment planned in the period (by DateTP), by provider: Planned, and of that Completed (and SameDay: completed the day it was planned), Scheduled, and Unscheduled split as in `plan_status`. Counts and $; hygiene codes left out. TDC Sep–Nov, Dr. Millet: $447,882 planned, $163,436 completed ($40,886 same day), $48,174 scheduled, $236,272 not scheduled (129 presented, 293 to discuss).
- **`new_patients_by_source`** (from/to): new patients by their first "referred from" source, with their production since the first visit. A patient who referred is shown as "Patient referral", another person as "Other person", and no source as "Unknown". Only sources (e.g. WORD OF MOUTH, GOOGLE) and referring doctors are named; a patient's or private person's name never is. TDC 2026: patient referral 47, drive-by 18, word of mouth 12, unknown 11, Google 8…
- **`visit_counts`** (from/to, optional providers): completed visits per day, for the office and per provider (appointments with a procedure they completed), for production per visit. TDC November: 183 office visits, 161 doctor, 95 hygiene.
- Demo: referral sources (a source, a referring doctor, a patient, another person) on the new patients.

## 0.36.2 — 2026-12-03

**Urgent fix** for the gateway stopping at TDC after about 2 hours (#88, TDC-Office-Plan #317) and Treatment Finder lock-ups (#87). Each Finder page load ran a whole-office insurance report that took about 50 s. A few of those filled the gateway's 4 Open Dental slots, and every other request waited, even ones whose module had already given up.

- **Slots can't get stuck.**
  - Each Open Dental request now gives up after **25 s** (`OD_TIMEOUT_MS`), and a hard timer frees its slot even if it never settles.
  - A request that waits longer than that for a slot is answered **busy** (HTTP 503) instead of queueing forever.
  - When a module stops waiting (closes the connection), its requests leave the queue, or are cut off, so they never run for nobody.
- **`/health` shows slot use** (`openDentalSlots`: limit, inUse, waiting, oldestMs, oldestWaitMs, timeoutMs; numbers only), so modules can say "Open Dental is busy".
- **`insurance_remaining` and `xray_history` are fast** (Finder agent's measured fix).
  - Benefit lookups no longer match `PlanNum OR PatPlanNum` per patient. `benefit.PatPlanNum` has no index, so that read the whole table for every patient.
  - Patient-level overrides are now read once and grouped, then the plan's own benefit is looked up by its index.
  - At TDC the whole office (2,567 primary plans) now answers at once instead of timing out. Same answers: 150 plans checked against the old SQL, 0 different.
- **New `finder_counts`:** the Treatment Finder's quick-pick counts in one row (NoFuture, RecallOverdue, BenefitsLeft), with the same rules as the lists they open. At TDC: 2,689 · 4,274 · 2,123. The Finder key may run it.

## 0.36.1 — 2026-12-02

- **Fix: module keys kept their install-day permissions** (#85, found by the Treatment Finder agent at TDC). A module's key never got the reports or rules added to its preset later. The runner inside an old Docker image even made *new* keys from its own old presets. So at TDC the Finder couldn't use `unscheduled_by_patient` / `unscheduled_totals` and fell back to a list cut at 1,000 rows ("at least $633,118 · 158 patients" instead of $6.5M · 1,590).
  - Now the gateway brings every automatic module key up to **its own current presets** each time it starts, before reading the config. The update itself restarts it, so a new release reaches every module without a new image or switching modules off and on.
  - Only the permissions change (allow rules, reports, actions, body limit, patient-name setting, the preset's row limit); the key, on/off and anything else stay. Apps that aren't modules, and hand-made configs, are never touched.
  - Logged as "module keys: updated permissions for finder" (never a key).
- **The Finder key reads up to 5,000 rows** (`maxRows` in its preset), so counts like "no future appointment" (6,379 at TDC) aren't cut at 1,000.

## 0.36.0 — 2026-12-02

- **`od_plan_procedure` can put planned work on an appointment** (`apt_num`, #78). It must be that patient's scheduled appointment, today or later. The procedure then shows on that visit in Open Dental, with the appointment's date, and is read back after saving.
- **`core/appointment-plan.js`**: the shared checks for this, and `planXray()` for the Daysheet's coming *Plan BWX/FMX* button (TDC-Office-Plan #285, approved by Ryan). Only the office's x-ray codes (default D0272, D0274, D0210); no second one if that code is already planned; the hygienist on the visit as provider. The gateway action that uses it comes next, after a live test on 8133.

## 0.35.0 — 2026-12-02

New reports for the Daysheet, Morning huddle and Practice Numbers (Ryan, 2026-12-02). Each has a demo answer and was checked on TDC's Open Dental (after hours, totals only).

- **`goals_by_day`** (#76): `daysheet_goals` for every day from `from` to `to` (up to 93 days). Add the days up for the month's goal; with `production_by_day` that gives produced + scheduled = projected. November at TDC: goal $101,268, scheduled $126,988.
- **`recall_totals`** and **`reappointment_rate`** (#80), counts only.
  - Hygiene recall (Prophy, Child Prophy, Perio): patients with a recall, due or overdue, booked, and overdue more than 6 months.
  - By default only patients seen in the last 18 months (`seen_within_months`, 0 = everyone). Without it, thousands of long-gone patients made the numbers meaningless: 3,845 vs 930 at TDC.
  - Reappointment: hygiene visits, and how many left with the next one booked. TDC, Jun–Nov: 651 of 701 (92.9%).
- **`staff_hours`** (#79): hours from Open Dental's time clock per day (home and lunch periods plus adjustments, breaks not counted, as on the time card), and how many clocked in. No names, no per-person hours. November at TDC: 501.6 hours over 19 days.
- **`plan_status`** (#77): for a list of patients, planned treatment not scheduled. Split, as Ryan decided, into *schedule* (planned before their last visit, so presented), *discuss* (planned at or after it) and *declined* (priority Declined). Same procedures as `unscheduled_treatment`.
- **`daily_wins`** (#77): one day's production, new patients, treatment scheduled that day (on appointments made that day for a later day) and same-day treatment (planned and completed the same day), totals only. 2026-12-01 at TDC: $6,381 produced, 26 procedures ($9,775) scheduled.
- **`next_openings`** (#75): the next free time in a production block, a filling block and a hygienist's hours. By Ryan's choice, the blocks are blockouts named PRODUCTION and FILLS/EXT (`production_types` / `filling_types` to change them). Production and filling time must be at least `block_minutes` (30); hygiene time must be at least `hygiene_minutes` (60) with no appointment or blockout. The first `count` (3) of each kind, from now, up to 120 days ahead. No patient data. At TDC (checked live): production Mon Dec 7, 8:00–11:00, Op 4; hygiene Tue Dec 8, 9:00–10:00; no filling blocks in the next two weeks.
- **Gateway keys:**
  - The Daysheet key may run `goals_by_day`, `production_by_day`, `production_by_provider`, `plan_status`, `daily_wins` and `next_openings`.
  - The Practice Numbers key may run `daysheet_goals`, `goals_by_day`, `staff_hours`, `recall_totals`, `reappointment_rate` and `daily_wins`.
- **Demo:** an invented time clock for five staff, appointment creation dates, and PRODUCTION / FILLS/EXT / LUNCH blockouts with their operatories.

## 0.34.0 — 2026-12-02

- **Unscheduled treatment by category, in the database** (Report request #73, from the Treatment Finder). `unscheduled_treatment`, `unscheduled_by_patient` and `unscheduled_totals` take an optional **`code_prefixes`**, the start of procedure codes, e.g. `["D2"]` for restorative or `["D60","D61"]` for implants. Only those procedures count, so totals, procedure counts, codes and `min_total` apply to just that category. Each entry must be a letter and up to 3 digits; anything else is refused. The demo Open Dental answers it too. The Finder's Category filter can now get one row per patient instead of reading every planned procedure.

## 0.33.1 — 2026-12-02

**Urgent fix** (issue #71, found on the live install with PatNum 8133).

- **Every list is now read to the end.** Open Dental hands out lists 100 rows at a time, oldest first. Several tools read only the first 100, so:
  - after saving a commlog (Insurance, Treatment Finder call notes, Claude), the check couldn't find it for any patient with over 100 commlogs (896 patients at TDC; up to 546 for one). The save worked, but the tool said *not applied*, and a retry would have written a duplicate;
  - the insurance plan tools saw only the first 100 of the office's 297 carriers, so a plan for a later carrier could have created a **second carrier** with the same name.
  The same fix covers treatment plans and their items, tooth chart marks, procedure notes, medications, commlog types and labs.
- **No tool acts on part of a list.** If a list is bigger than the connection reads at once (the gateway's row limit, 1,000 by default), the tool stops and says so, and nothing is changed. A plan search by group number alone (1,727 plans at TDC) now asks for the carrier name or payer ID.
- **The demo Open Dental pages like the real one** (100 rows at a time), so tests catch this from now on. New test: a patient with 130 commlogs and 120 extra carriers.

## 0.33.0 — 2026-12-02

- `od_set_medication_notes`: replace the notes on a generic in the medication list (Open Dental keeps notes on generics only; a brand is refused with its generic's number). Behind "Allow chart changes", read back after saving, and skipped when the note already matches. Office style: one short line, drug class and what it treats.

## 0.32.1 — 2026-12-01

- **Fix: Settings → Providers was empty** (issue #68, found by the Dashboard agent, TDC-Office-Plan #257). The gateway wrote `providers.json` with no providers, on the demo and on the real Open Dental, so provider colours stopped working. It now reads the providers list correctly. A new test switches to the demo and checks that DDS1, HYG1 and HYG2 are listed. No other part of the code had the same mistake.

## 0.32.0 — 2026-12-01

From Ryan's first live install (issue #66) and the Treatment Finder (issue #65).

- **Reports no longer pass off part of a list as all of it.** A report that reaches its own row limit now answers `truncated: true` with the `limit`, like it already did when Open Dental cut it off, so pages can say "showing the first N". On the office Open Dental, `unscheduled_treatment` stopped at 2,000 procedures out of 9,839 (about the first tenth of the alphabet).
- **New `unscheduled_by_patient`**: one row per patient (procedures, total, oldest plan date, codes), same filters as `unscheduled_treatment`, up to 5,000 patients. For whole-office lists.
- **New `unscheduled_totals`**: patients, procedures and dollars, never cut off. On the office Open Dental: 1,590 patients, 9,839 procedures, $6,507,296, matching the issue's own count; `unscheduled_by_patient` returns the same 1,590 patients and total (both checked live, after hours, with totals only).
- Both are in the Daysheet and Finder presets and have demo answers; a test checks that list, patient rows and totals agree.
- **Up to 4 requests at once** to a local Open Dental or API Service (was one at a time, so one slow page made everything wait; a cold Practice Numbers page took 93 s). Still one at a time, spaced, for Open Dental's cloud API. `concurrency` option (1-8); the gateway reads `OD_CONCURRENCY`. A failed request frees its place.
- **Finder preset adds call notes** (#65, TDC-Office-Plan #248, approved by Ryan): `POST /commlogs` and `GET /commlogs`, nothing else (no PUT, no DELETE). Written with core `od_add_commlog`, read back.

## 0.31.0 — 2026-12-01

Insurance module, part 3 (issue #56): the write tools, tested live on test patient 8133.

- **`core/insurance-tools.js`, `buildInsuranceTools(client, { allowWrites })`**, for the Insurance module (vendored with `sync-core`), called only after a staff member taps Confirm. Claude in chat doesn't get them. `od_ins_find_plans` (read), `od_ins_create_plan`, `od_ins_update_plan`, `od_ins_add_coverage`, `od_ins_update_coverage`, `od_ins_set_benefits`, `od_add_commlog` (type "Insurance" by default) and **`od_ins_mark_verified`** (Open Dental's own Insurance Verification date, enrollment or benefits). Every tool checks the patient and that the coverage belongs to them, validates every input and refuses unknown fields, never deletes, never touches claims, payments or the ledger, refuses with `code: "changed"` when Open Dental no longer holds what the person saw (`expect`), and reads back what it wrote. Benefit changes are all checked before any is saved.
- **The `insurance` preset gets its writes**: POST `/carriers`, `/insplans`, `/inssubs`, `/patplans`, `/benefits`, `/commlogs`; PUT on the first five and `/insverifies`. Never DELETE.
- **New reports** for the tools' read-back: `insurance_verify_dates` (enrollment and benefits verification dates per patplan) and `insurance_plan_usage` (subscribers and patients per plan). **`insurance_verified`** now returns the newer of the "Benefits verified" commlog and Open Dental's verification dates.
- **Live test on 8133 (2026-12-01, after hours):** created carrier "ZZ TDC TEST Carrier" and plan 4951, refused a duplicate plan, refused stale updates, updated plan and carrier, added 8133's coverage (refused a duplicate), updated subscriber ID and dates, added and updated benefits (annual max, deductible, cleaning limit), added an Insurance commlog, set both verification dates, and checked the reports. 8133's test coverage now ends 2026-12-01; the test carrier and plan stay (the API can't delete them). Found and fixed: Open Dental reformats phone numbers ("(541) 555-0100" → "(541)555-0100"), so phones are now compared by their digits; the demo stores them the same way.
- The demo Open Dental: `PUT /insverifies`, commlog types (category 27).
- The 0.30.3 test build had these tools in the Claude connector for the live test; this release takes them out again.

## 0.30.2 — 2026-12-01

Insurance module, part 2 (issue #54).

- **`insurance` preset**: reads patients, carriers, coverage categories, procedure codes, commlogs, plans, subscribers, patient coverage, benefits and code groups, and runs `insurance_coverage`, `insurance_benefits`, `insurance_verified`, `insurance_remaining`, `xray_history`, `patient_treatment_plan` and `daysheet`. 64 KB bodies. The Dashboard's module `insurance` gets it.
- **Its writes come later**: exactly POST `/carriers`, `/insplans`, `/inssubs`, `/patplans`, `/benefits`, `/commlogs` and PUT on the first five, never DELETE, no claims, payments or ledger. They join the preset in the release tested live on test patient 8133, with the write tools (#56). Until then the demo's `dev` key carries them.
- **Demo test key `insurance`: `odg_test_insurance_key_0007`** in `npm run demo`.
- **The demo Open Dental answers and accepts those writes like Open Dental's API**: coded values as words (`"Self"`, `"Limitations"`, `"CalendarYear"`, `"Individual"`), required fields, unknown fields and bad words refused, all or nothing. Also `GET /covcats`, `/carriers/{n}`, `/insplans`, `/inssubs`, `/benefits/{n}`.

## 0.30.1 — 2026-12-01

- **`insurance_remaining` gains `LastVerified`** (Daysheet, issue #60): the newest date in Open Dental's own insurance verification (`insverify`) for the patient's primary plan, from the patient's enrollment check (VerifyType 2, the patplan) or the plan's benefits check (VerifyType 1, the plan); `null` when never verified (`0001-01-01` counts as never). Two indexed lookups, not one OR, so it stays quick. Demo: one primary plan verified 5 days ago, one 200 days ago, the rest never.
- A test now checks that every report's declared columns are in its SQL (it caught `LastVerified` missing from the outer select before release).

## 0.30.0 — 2026-12-01

Insurance module, part 1 (issue #55): three read-only reports, as recorded in Open Dental (never a live check with the insurer). Each has a demo answer and was checked on the office Open Dental with count-only queries.

- **`insurance_coverage`** `{ patient }`: one row per plan the patient has (every ordinal): patplan (ordinal, relationship, patient ID), subscriber (number, "Last, First", ID, effective and term dates), plan (group name and number, renewal month, type, first 500 characters of the note), carrier (name, payer ID, phone, address), how many patients share the plan, this benefit year's start, annual maximum, used and remaining (the `insurance_remaining` rules, for this subscriber), and the individual general deductible with how much is met this benefit year.
- **`insurance_benefits`** `{ plans, patplans }`: the plans' benefit rows and patient-level overrides, with coverage category, procedure code and code group names. Raw rows.
- **`insurance_verified`** `{ patients }` or `{ date }` (everyone on that day's schedule): the date of the newest commlog whose note starts with "Benefits verified".
- Demo Open Dental: carriers with payer IDs, phones and addresses; coverage categories with coinsurance percentages; individual deductibles and deductibles applied on claims; a code group; a few "Benefits verified" notes. All invented.

## 0.29.1 — 2026-12-01

- Same tools as 0.29.0, with a new version number so Claude desktop will install it over the 0.29.0 test build installed by hand. This brings the 0.28.1 self-update fix to that computer; after this install, updates arrive by themselves again.

## 0.29.0 — 2026-12-01

- **Medication tools** (`core/medication-tools.js`), all chart changes behind "Allow chart changes", each read back from Open Dental:
  - `od_list_medications`: search Lists > Medications with each entry's generic link and hidden flag.
  - `od_get_patient_medications`: one patient's medication entries (note, start/stop dates, discontinued).
  - `od_create_medication`: add a generic, or a brand linked to a generic (refuses an existing name and a link to a brand; reports an older Open Dental that ignores the link as NOT made).
  - `od_set_medication_hidden`: hide a retired entry from the pick list, or show it again.
  - `od_add_patient_medication`, `od_update_patient_medication` (note, dates, provider), `od_remove_patient_medication`: one patient's entries, checked to belong to that patient; hidden medications can't be added.
- Found in a live test on the office Open Dental (test patient 8133, 2026-12-01): a medication's name and generic link can never be changed once saved, and the API has no merge. Fixes are "create the correct entry, then merge the old one into it" with Open Dental's Tools > Misc Tools > Merge Medications, which keeps every patient's entry, note and dates. These tools never delete or merge medications.
- Demo Open Dental: an invented medication list and patient medication entries; saved demo data from an older version gets the new lists.

## 0.28.1 — 2026-12-01

- **Fix: the Claude connector couldn't update itself inside Claude desktop.** Before using a download, it test-starts it as a separate program using the runtime it's running on. Inside Claude desktop that runtime is the app itself, not Node, so the test failed with no message and every update was refused (seen on the office PC: 0.24.1 refused 0.28.0). Now the test asks that runtime to act as Node, and if a separate start can't run at all it loads the new code in place and builds its tools without connecting. A real problem in the new code still refuses the update, with the error. **This fix lives in the part that doesn't update itself, so install this version by hand once;** after that, updates arrive by themselves again.

## 0.28.0 — 2026-12-01

- **New report `finder_patients`** (Treatment Finder, issue #51): every active patient with `Age` (whole years today, never the birthdate), `PriProv`/`Provider`, `LastVisit` (last completed appointment) and `NextVisit` (next scheduled from today). Filters: `patients` (up to 500), `provider`, `min_age`/`max_age`, `last_visit_after`/`last_visit_before`, `limit` (2000). No phone, email or address. In the `finder` preset, with a demo answer. Checked on the office Open Dental with a count only.
- The Docker images' license label now matches the repository's license (all rights reserved).

## Unreleased

- **License changed to "All rights reserved"** (Ryan, 2026-12-01). From the next release on, the code may be read but not copied, changed, sold or used without written permission. Earlier releases keep the MIT license they were published with.

## 0.27.1 — 2026-12-01

- **Demo Open Dental, for Voice Charting (#167):** procedure default notes (`DefaultNote`) on D0120, D0150, D1110, D1120, D2391–D2393, D2740, D2950 and D7140, with blanks like `Shade ___.`; two more Auto Notes (Composite, Periodic exam) with their prompts.
- **The demo image listens on the server itself only** (`HOST=127.0.0.1` by default, for the Installer), so it never shows up on the office network by accident. Set `HOST=0.0.0.0` deliberately to reach it from a bridged container.

## 0.27.0 — 2026-12-01

Last steps of the shared demo Open Dental (issue #42).

- **`npm run demo`** (also `npm run dev`, `npm start`, and **start-demo.cmd**): the demo Open Dental and the **real gateway** in front of it, on this computer only, connected exactly as in the office (the demo's address, stand-in keys, demo detected). Same published test keys as before, plus `lab` (`odg_test_lab_key_0006`). What's written is kept in `demo-data/`; `--fresh` starts over; `--today`, `--port`, `--od-port`. Its `/health` says `"opendental": "demo"`. For modules: `TDC_DEMO_ONLY=on`, `GATEWAY_URL=http://127.0.0.1:8787`, `GATEWAY_KEY=<test key>`.
- **The old demo gateway is retired:** `gateway/demo/`, the root `server.js` (its Hostinger app) and `scripts/dev-gateway.js` are gone. The tests run the real gateway against the demo Open Dental.
- **Docs:** README, docs/tdc-office.md (demo Open Dental, `TDC_DEMO_ONLY`, `checkDemoOnly`), docs/truenas.md (no `TDC_STAGE`), CLAUDE.md (every report gets a demo answer).

## 0.26.1 — 2026-12-01

- **Demo Open Dental, for the Daysheet's list (#42):** insurance now pays up to each plan's annual maximum per benefit year, so most patients have benefits left and some have used them up; a savings plan with **no annual maximum on file**; an unscheduled **crown with its buildup** on one tooth and an **implant crown with its abutment**.
- **Backup and restore, after the demo change (TDC-Office-Plan #77):** the gateway's part records `"opendental": "demo" | "real" | "not-set"` (from `status.json`; `"stage"` still written for older readers). A restore is **no longer refused** for demo vs real: the gateway detects which Open Dental it's on afterwards anyway. When they differ, `status.json`'s `restore` says `"warning": "demo-real-mismatch"` with `"opendental": { "backup", "now" }`. The `"wrong-stage"` result is gone.

## 0.26.0 — 2026-12-01

Third step of the shared demo Open Dental (issue #42): **the demo itself**.

- **New Docker image `ghcr.io/mullet156/opendental-demo`** (`opendental-demo/`, port 30223, data in `/config`). One invented practice that answers like Open Dental's API Service, with every answer marked `X-TDC-OpenDental: demo`, so the gateway reports `"opendental": "demo"`. Any keys are accepted. See `opendental-demo/README.md`.
- **Every report has a demo answer** (a test checks it). It reads each report's label and answers in the real report's columns. The 18 reports that had none now do: production by code, procedure counts, adjustments, write-offs, patient and insurance payments, collections by month, A/R aging and totals, outstanding and unsent claims, recalls, lab turnaround, the two lab clean-up lists, and the lab sync list.
- **Two years of invented history:** restorative work most clinic days (about $30–35k a month), about 40 new patients, insurance claims (received, sent, waiting, unsent), patient payments, adjustments, balances by age (two credit balances), recalls (some overdue), and a year of lab cases with their seat appointments (a few never marked received).
- **Writes work and are kept** in `/config/demo-state.json`. `POST /api/v1/tdc-demo/reset` starts over (the Dashboard's Reset demo data, through the gateway). "Today" follows the calendar: rebuilt each day until something is written, then shifted by whole weeks.
- The invented office moved from `gateway/demo/` to `opendental-demo/` (the old demo gateway still uses it until it retires in the next step).
- CI builds and starts the demo image; the Release workflow publishes it next to the gateway image.

## 0.25.2 — 2026-11-30

The gateway's side of TDC-Office-Plan #145 (approved): demo or real Open Dental, picked in the Dental Dashboard.

- **Demo with only an address.** When the Dashboard drops `opendental.env` with only `OD_BASE_URL` (the demo, `http://127.0.0.1:30223/api/v1`), the gateway first checks that address. If it answers as the demo, it switches and **removes the real keys**, so they're never sent to the demo; it uses stand-in keys the demo accepts. If the address isn't the demo, it's treated as a plain address change and the keys stay. Back to real: the Dashboard sends the address and both keys, as before.
- **`status.json`**: `"opendental"` can now be `"demo"`, with `"stage": "design"` (and `"live"` for a working real one). With no keys and an address that isn't the demo, it says `"not-set"`, and every Open Dental call through the gateway answers "keys not set" (503).
- **Reset demo data**: an empty `inbox/demo-reset` makes the gateway tell the demo to start over (`POST …/tdc-demo/reset`), then write `"demoReset": { "at", "result": "ok" | "failed" | "not-demo" }`. It refuses with `"not-demo"` unless the Open Dental answers as the demo; a real Open Dental is only ever asked for the provider list.
- **Lab tracker sync never runs against the demo**: it starts only once Open Dental has answered as a real one, so invented cases can't reach the real Lab Tracker.

## 0.25.1 — 2026-11-30

Second step of the shared demo Open Dental (issue #42).

- **Every report's query carries a label** right after `SELECT`: `/* tdc-report:<name> v1 {<checked parameters>} */`. Real Open Dental ignores it (checked on the office Open Dental with a harmless count); the demo Open Dental will read it and answer in the real report's columns. The parameters are only the already-checked values (dates, numbers, codes), and can't end the comment early. Core: `labelSql`, `parseLabel`. A test checks every report in `core/reports.js` has its label.
- TDC-Office-Plan #145 (approved) settles `status.json`: `"opendental"` gains the value `"demo"`; #150 is closed.

## 0.25.0 — 2026-11-30

First step of the shared demo Open Dental (issue #42, CONTRACT §1).

- **The gateway tells demo from real by itself.** `/health` now says `"opendental": "demo" | "real" | "not-set"`. The shared demo Open Dental (`opendental-demo`, coming next) marks every answer with the header `X-TDC-OpenDental: demo`; a real Open Dental never does. The gateway reads it from every Open Dental answer, and asks for the provider list (no patient data) at start and every 5 minutes when nothing else has. It starts at `"not-set"` and restarts whenever its Open Dental settings change, so it can't keep an old answer. Nobody can set it by hand.
- `"stage"` and `"fake"` follow from it during the switch-over: demo → `"design"`, `true`; real → `"live"`, `false`. The old demo gateway says `"demo"`.
- **Shared core: `checkDemoOnly(client, process.env)`**, the CONTRACT §1 check: with `TDC_DEMO_ONLY=on` it refuses unless the gateway says `"demo"`. `TDC_STAGE=design` still counts as `TDC_DEMO_ONLY=on`, and `live` as unset. `checkStage` stays as the old name (now the same check; `"live"` no longer refuses the demo, per the contract). Older gateways without `"opendental"` are read from `stage`/`fake`. Modules: `node scripts/sync-core.js 0.25.0`.
- Not yet: `status.json`'s demo/real field waits on the contract question in TDC-Office-Plan #150 (its `"opendental"` already holds the connection test).

## 0.24.1 — 2026-11-30

- **Download names carry the version** (Ryan, 2026-11-30): `opendental-0.24.1.mcpb` and `opendental-0.24.1.plugin` (was `opendental.mcpb` / `opendental.plugin`), like the gateway downloads. Claude desktop recognises the extension by what's inside, so installing a renamed file still replaces the one you have, with your settings. The self-updating connector (0.24.0) doesn't use these files, so nothing else changes.

## 0.24.0 — 2026-11-30

- **The Claude connector keeps itself up to date** (Ryan, 2026-11-30): install `opendental.mcpb` once more, and after that new versions arrive by themselves. When Claude desktop starts the connector (and once a day), it checks GitHub's latest regular release, downloads the new `opendental-connector-<version>.tar.gz`, checks it against the release's `SHA256SUMS`, test-starts it, and uses it the next time Claude desktop starts. A version that won't load or fails to start twice is dropped and the one before is used; it never goes below the version installed from the file. Only GitHub is contacted, with nothing about the office. New setting **Keep this connector up to date** (on); with it off, the old "tell me about new versions" note works as before. "Check my Open Dental connection" shows the running and installed version, what's downloaded and waiting, and the last check, and checks again right then when the last check is over an hour old.
- The extension is now a small launcher (`server/index.js`, `self-update.js`, `tar.js`) plus the connector itself (`server/main.js` and `core/`), which is what updates replace. Releases add `opendental-connector-<version>.tar.gz`.
- README: the connector is for chatting with Claude on a computer and isn't part of the TDC Office install (the suite uses the gateway). The update note no longer says to double-click the file.

## 0.23.1 — 2026-11-30

- **`daysheet` adds `ProvHyg`**: the hygienist's provider number (0 when there's none), next to `ProvNum`, so the Daysheet can colour hygienists from Settings → Providers (asked on #20; TDC-Office-Plan #87). `ProvNum` and `ProvHyg` are always numbers.

## 0.23.0 — 2026-11-30

- **Voice Charting can read Auto Notes and the tooth-numbering setting** (issue #35, asked by the Voice Charting agent): the `voice` key may `GET /autonotes` and `/autonotecontrols` (templates and their prompts, no patient data). New report **`tooth_numbering`** returns only Open Dental's `UseInternationalToothNumbers` as `System` (`universal`, `fdi`, `haderup`, `palmer`) and `Value`. The key still can't read `/preferences`, which holds about 1,000 settings, possibly including other integrations' stored passwords. Procedure default notes were already readable (`/procedurecodes`). The demo gateway has fake Auto Notes.
- **The Dashboard's backup test vector** (TDC-Dental-Dashboard `test/fixtures/backup-vector.json`, its gateway entries) is in the gateway's tests: it opens byte for byte and restores (plan #77).

## 0.22.1 — 2026-11-30

- **`lab` preset for the Lab Tracker module** (CONTRACT §1, §4; plan #72): read lab cases, labs, turnarounds, the linked appointment, patients and providers; create and update lab cases (nothing else); reports `lab_cases_open` and `lab_turnaround`. Switching the Lab Tracker on in the Dashboard now gets it a key. The Supply Room and Maintenance Tracker (`"opendental": "none"`) get no key, as the contract says.
- **Fix:** the module-key check said "no gateway preset for …" every 5 seconds for a module without one; now once per change, and never for the modules that don't use Open Dental.
- docs/truenas.md: the tunnel token is a file the Dashboard writes (`/module-settings/tunnel/token`, read with `--token-file`), not a setting in the YAML; module ports 3101–3107. docs/tdc-office.md: the stage diagram matches the plan (fake data on laptops; real data only in the office) and lists what the Lab Tracker, Supply Room and Maintenance Tracker may do.

## 0.22.0 — 2026-11-30

- **The shared settings folder is `/module-settings`** (Ryan, 2026-11-30; CONTRACT §8, §10): on the host `${TDC_DATA}/module-settings` (at TDC `/mnt/<pool>/tdc-office/module-settings`), in the gateway's container `/module-settings` (was `/modules`). The drop box, `status.json`, `update.json`/`version.json`, `enabled.json`, each module's `module.env` and the backup files all go there. `TDC_MODULE_SETTINGS_DIR` sets it (the old `TDC_MODULES_DIR` still works). Docs and `compose.yaml` updated; nothing was installed under the old name.
- **Provider list for the Dashboard** (plan #87, CONTRACT §8): at start, once an hour and after new Open Dental keys, the gateway writes `/module-settings/gateway/providers.json`: `{ updatedAt, providers: [{ provNum, abbr, name, odColor, hidden, hygienist }] }`. `odColor` is Open Dental's provider colour as `#RRGGBB` (the API sends `"164,164,255"`). Staff only, those six fields; Open Dental's provider record also holds an SSN and birthdate, which are never copied.

## 0.21.0 — 2026-11-29

- **The gateway's part of the settings backup** (issue #26, TDC-Office-Plan #77, approved by Ryan). Through the same drop box as the Open Dental keys, so the Dashboard never reads the gateway's `/config` and never sees the passphrase:
  - **Backup:** `inbox/backup-<id>.json` (`{ id, key, aad }`) → `outbox/backup-<id>.part` (`{ iv, tag, data }`, mode 600). The part is gzip'd JSON sealed with AES-256-GCM, additional data `tdc-office-backup/1/gateway`. It holds `gateway.config.json` without the apps' key hashes, plus `OD_BASE_URL`, `OD_API_PLAN`, the Open Dental developer and customer keys, and `LAB_SYNC_SECRET` (the lab tracker needs the same one, or cases come in twice). Not `logs/`, `code/` or runner state.
  - **Restore:** `inbox/restore-<id>.part` + `restore-<id>.json` → the config and keys back in `/config`, every app with a key nobody has, fresh keys for the modules switched on in `enabled.json`, a restart and the connection test. Refused when the backup's stage isn't this gateway's (`wrong-stage`) or it was made by a newer gateway (`failed`, "update first").
  - `status.json` gets `"backup"` / `"restore": { id, result, at }`. Inbox files are deleted even when they're bad. Only the id and ok/failed/wrong-stage are logged.
  - `test/fixtures/backup-vector-gateway.json`: a fixed, made-up test vector of the format, for the Dashboard to check against.
- Apps other than the modules (e.g. a key made by hand for a script) come back from a restore with a key nobody has: make a new one with `cli.js new-key`.

## 0.20.0 — 2026-11-29

- **Module keys are automatic in the one-file install** (issue #25, CONTRACT §10). The gateway reads `/modules/enabled.json` (the Dashboard's module switches). For each module switched **on** it makes a key with that module's preset and writes `GATEWAY_KEY` into `/modules/<id>/module.env` (mode 600, keeping the Dashboard's `MODULE_SECRET`), then restarts to use it. For each module switched **off** it disables the app, replaces its key with one nobody has, and removes `GATEWAY_KEY`. Apps that `enabled.json` doesn't name are never touched; keys are never logged. Module ids `daysheet`, `finder`, `voice`, `numbers` (and `treatment-finder`, `voice-charting`, `practice-numbers`, `dental-daysheet`).
- **A new install needs no setup command:** with `/modules` mounted and no `gateway.config.json`, the gateway writes a starting config (stage from `TDC_STAGE`, default `live`; no apps yet, `"moduleKeys": "auto"`). Open Dental keys come from the Dashboard (0.18.0). `cli.js init` stays for setting up by hand.
- **Image (CONTRACT §10):** runs as user `568:568` (was Node's user), and no longer sets `AUTO_UPDATE` itself; a value in the image counted as "set in the YAML", so the Dashboard's auto-update switch could never take effect. Updates are still on by default.
- **docs/truenas.md and `compose.yaml` use the suite's folders:** `/mnt/<pool>/tdc-office/gateway` → `/config` and `/mnt/<pool>/tdc-office/modules` → `/modules`, on an encrypted dataset. There's a step for moving a gateway installed earlier into `tdc-office/gateway`, a section for any Docker host, and a pointer to TDC-Office-Installer's INSTALL.md for the full install.

## 0.19.0 — 2026-11-29

- **New report `daysheet_goals`** (issue #19, for the Daysheet's goal cards): per provider scheduled or with scheduled work that day: `HourlyGoal` (Open Dental's provider hourly production goal), `Hours` (provider schedule), `Goal` = hourly × hours, and `ScheduledProduction`. In the `daysheet` preset.
- **`daysheet` adds** `Age` (whole years on the appointment date; never the birthdate), `ProvNum`, `OpNum`, `OpOrder` (the operatory's order in the appointment book), `ProcDescript` and `ScheduledFee` (issue #20).
- **`insurance_remaining` adds** `BenefitYearStart`, `AnnualMax` and `Used`, so a page can show "$932 of $2,000 left" (issue #20). The benefit year still follows the plan's renewal month.
- The demo gateway has provider goals and a provider schedule, so both work on fake data.
- Checked read-only on Open Dental 26.2.40 (counts only).

## 0.18.0 — 2026-11-29

- **Every key is entered in the Dental Dashboard** (TDC-Office-Plan issue #70, CONTRACT §8 and §10). The gateway's side, active when the shared folder `/modules` is mounted:
  - **Open Dental keys drop box:** the gateway reads `/modules/gateway/inbox/opendental.env` (`OD_DEVELOPER_KEY`, `OD_CUSTOMER_KEY`, optionally `OD_BASE_URL`), moves the values into its own `/config/.env` (mode 600), deletes the file and restarts with them. Links, large files and odd characters are refused (and deleted). Key values are never logged.
  - **`/modules/gateway/status.json`:** `opendental` = `ok` / `wrong-key` / `unreachable` / `not-set`, plus `testedAt`, `keysSetAt`, `stage` and `version`. No key values, no patient data. It's tested at start, after new keys, hourly, and when the Dashboard writes **`inbox/test-now`** (answered and deleted). The test reads only `GET /providers`.
  - **`update.json` → `version.json`:** auto-update switch, pin a version (older is fine), **Update now**, **Roll back** (goes to the previous version and won't reinstall the one it left). The request is cleared once acted on. `AUTO_UPDATE` in the YAML wins.
- **The gateway runs without Open Dental keys** instead of exiting: `/health` answers, Open Dental calls answer 503 "Open Dental keys aren't set yet", and the lab sync waits. (Before, a new install would restart every 10 seconds until keys were set.)
- docs/truenas.md: "Settings from the Dental Dashboard". The Dashboard listens on port **3443**, so the future tunnel's Service URL is `https://127.0.0.1:3443`.

## 0.17.0 — 2026-11-29

- **Write to the Chart's Treatment Notes box** (Open Dental 25.2.14 or newer; the patient note's `Treatment` field). Needs "Allow chart changes".
  - `od_get_treatment_note`: read it.
  - `od_add_to_treatment_note`: add a line at the end, keeping everything already there (optionally starting with today's date).
  - `od_replace_treatment_note`: rewrite or clear it. Claude must pass the text it read; if the box changed in between, nothing is saved. The old text comes back so it can be put back.
  - Every write is read back from Open Dental; a write that didn't stick is reported as not made.
- The Voice Charting key (`voice` preset) may read and write patient notes (`GET`/`PUT /patientnotes/*`). The demo gateway has an empty Treatment Notes box for each fake patient.

## 0.16.0 — 2026-11-29

- **The Claude connector tells you when a newer version is out** (Ryan, 2026-11-29). Claude Desktop doesn't update extensions installed from a file, so the connector checks GitHub's latest regular release (never test builds) at start and once a day. If it's newer, the first answer after that carries a short note with the download link, once per session, and `od_connection_check` always shows the installed and latest version. It sends only one request to the GitHub API, nothing about the office; failures are silent. New setting **Tell me about new versions** (on by default) turns it off.

## 0.15.1 — 2026-11-29

- `cli.js init` no longer tells you to put module keys in "Hostinger apps"; they go in each module's settings (the apps run in the office now).
- The gateway on the office TrueNAS box is running and reaching Open Dental (Ryan, 2026-11-29).

## 0.15.0 — 2026-11-29

- **The Windows gateway updates itself** (Ryan: installing each new version by hand was too much work). Setup's startup task now runs the updater (`gateway\runner.js`, the same one as on TrueNAS), which runs the gateway and the lab sync and, once a day at 3 am, installs a newer **regular release** from GitHub: checked against the release's SHA256SUMS and your settings, then confirmed by `/health` within a minute, or rolled back and never retried. New `settings.txt` lines: `AUTO_UPDATE` (yes/no, default yes) and `UPDATE_HOUR` (0–23, default 3), saved in `data\.env`.
- The runner reads `AUTO_UPDATE` and `UPDATE_HOUR` from the config folder's `.env` too, and the gateway stops by itself if the runner that started it goes away, so a leftover gateway can never hold the port.
- docs/install-gateway-windows.md: "Replace the gateway already on the server", the one-time move to the self-updating gateway.

## 0.14.1 — 2026-11-27

- **The office apps and the gateway run inside the office, on TrueNAS** (Ryan, 2026-11-27, replacing 0.14.0's plan): patients in full, nothing leaves the office. docs/truenas.md now sets up the gateway in the **live stage** with every module's key, listening only on the NAS (`127.0.0.1:8787`). No tunnel ever points at the gateway.
- **Outside use** (later, after the DNS move): a Cloudflare Tunnel to the **Dashboard only**, behind a **Cloudflare Access** sign-in (emailed code to approved addresses). The guide covers both.
- The temporary quick-tunnel YAML from 0.14.0 is removed: it would put real data on the internet with no sign-in. `compose.yaml` is the gateway alone.
- The `numbers` key gets full names again. `"patientNames": "initials"` stays as an option for any key.

## 0.14.0 — 2026-11-27

- **The design-stage gateway on TrueNAS shares the office Open Dental with Practice Numbers only, patients as last name and first initial** (Ryan, 2026-11-27, issue #6). New per-app setting **`"patientNames": "initials"`**: the gateway turns `FName` into `FInitial` (like `D.`) and leaves out PatNum, Guarantor, birthdate, SSN, phones, address, email and the like from every answer (reports, Open Dental API and queries), before it leaves the office. `GET /v1/reports` lists the trimmed columns.
- The **`numbers`** preset uses it. The TrueNAS guide makes only the numbers key (`init --stage design --modules numbers`).
- **Before the DNS move:** `gateway/truenas/compose-quick-tunnel.yaml` runs a free Cloudflare quick tunnel (a temporary `trycloudflare.com` address, no account or domain). docs/truenas.md explains it.
- The demo gateway's Hostinger site was removed (issue #16): CLAUDE.md and docs/tdc-office.md no longer point to it. `npm run dev` stays for laptops and tests.

## 0.13.0 — 2026-11-17

- **Practice Numbers reports come from Open Dental's demo database, not fake data** (issue #14, Ryan's choice). The module builds against the design-stage gateway on TrueNAS; the fake demo answers those reports with a 501 that says so.
- New reports for trend charts: **`production_by_month`** (Month, ProvNum, GrossProduction, ProcCount) and **`collections_by_month`** (Month, PatientPayments, InsurancePayments, TotalCollections). Months are `yyyy-MM`.
- Every Practice Numbers report now declares its columns, so the rows are exactly those (no change to what they returned).
- The `numbers` key runs exactly the 16 Practice Numbers reports and changes nothing.
- All 16 were run read-only (counts only) against Open Dental 26.2.40 to confirm the SQL.

## 0.12.0 — 2026-11-16

- **Reports return only what the pages show** (issue #6, item 5; SITE-OUTLINE.md). Removed columns, for module agents:
  - `daysheet`: ProvNum, ProvHyg, OpNum, ScheduledFee
  - `unscheduled_treatment`: ProvNum, Provider, AptNum; **added** `PatientOldestDateTP` (the Unscheduled page's oldest plan date)
  - `no_future_appointment`: PriProv, Provider
  - `xray_history`: CountLast12Months, Carrier, and the PA category (the Daysheet shows BWX, FMX and Pano)
  - `insurance_remaining`: GroupName, BenefitYearStart, AnnualMax, Used (Remaining is still worked out from them)
  - `unsigned_notes`: Descript, ProvNum, NoteEntered
- **TrueNAS gateway now uses a Cloudflare Tunnel instead of Tailscale Funnel** (issue #6, Ryan's choice). `docs/truenas.md` covers moving toledodentalcare.com's DNS from GoDaddy to Cloudflare without breaking the website or email, creating the tunnel, and its address (`https://od-gateway.toledodentalcare.com`). `gateway/truenas/compose.yaml` adds a `cloudflared` service; its token goes in TrueNAS, never in GitHub.
- Behind a trusted local proxy, the gateway reads Cloudflare's `CF-Connecting-IP` for the visitor's address (for the wrong-key lockout), then `X-Forwarded-For`.
- `runReport()` returns exactly a report's declared columns, so nothing extra leaves the gateway even when the SQL reads more.

## 0.11.1 — 2026-11-16

- The gateway image is published as `ghcr.io/mullet156/opendental-claude` (named after the repository, so GitHub lets the release workflow publish it). The TrueNAS guide and compose file use the new name.

## 0.11.0 — 2026-11-16

- **Gateway on TrueNAS SCALE, through Tailscale Funnel** (issue #6; guide: `docs/truenas.md`). New image `ghcr.io/mullet156/opendental-claude` (published with each regular release) and a TrueNAS "Install via YAML" file (`gateway/truenas/compose.yaml`). It listens only on the NAS itself; the Tailscale app publishes it.
- **Self-updating:** the image runs `gateway/runner.js`, which checks GitHub once a day for a newer regular release (never test builds), verifies it against the release's new `SHA256SUMS`, checks it accepts the config, switches, and confirms `/health` answers with the new version, or goes back to the working version and never retries that one. `AUTO_UPDATE=off` turns it off.
- **`node gateway/cli.js init <folder> --stage design`** writes a design-stage config with a key and preset per TDC Office module, an `.env` to fill in, and a private `module-keys.txt`.
- **Safer when reachable from the internet:** after 10 wrong app keys from one address in 10 minutes, that address waits 15 minutes. `trustProxy` can list the proxy addresses whose `X-Forwarded-For` is believed (e.g. `["127.0.0.1", "::1"]` for Tailscale on the same box).
- Releases also include `opendental-gateway-<version>.tar.gz` (Linux) and `SHA256SUMS`. CI builds the image and checks its `/health`.

## 0.10.0 — 2026-11-16

- **Gateway stage** (CONTRACT.md §1, issue #6): `"stage": "design" | "live"` in the gateway config (Windows setup: `STAGE=` in `settings.txt`); unset means live, so a forgotten setting fails safe. `/health` reports `"stage"` (and still `"fake"`). The demo gateway says `"stage": "design"`. `checkStage()` now follows the stage: a design-stage module accepts the office gateway serving Open Dental's demo database, not only the fake demo.
- **Ryan's hygiene codes** are the default: D0120, D0140, D0150, D0210, D0272, D0274, D1110, D1120, D1206, D1208, D4341, D4342, D4346, D4355, D4910. One office-wide setting, `hygieneCodes` in the gateway config, applies to `unscheduled_treatment` and `no_future_appointment` (whose planned total now leaves hygiene out).
- **Demo gateway starts on Hostinger** (issue #5): the fake Open Dental now answers in-process instead of as a second web server, which LiteSpeed's `lsnode` took over.

## 0.9.0 — 2026-11-15

For the TDC Office web apps (design stage). See `docs/tdc-office.md`.

- **Gateway mode for `core/`:** `createClient({ gatewayUrl, gatewayKey })` (or `createGatewayClient`) gives the same client interface, but every call goes through the gateway with the module's own key. The existing tools (notes, group notes, planning, priorities, status, read-back checks) work unchanged. `runReport()` runs a named report on any client (gateway, direct or demo). `checkStage()` makes a module refuse to start in `TDC_STAGE=design` unless the gateway is the fake one.
- **Demo gateway with fake data:** `npm start` (Hostinger Node.js app) and `npm run dev` / `start-demo.cmd` (this computer, published test keys). A made-up office with a schedule today, planned treatment, insurance maximums and x-ray limits, benefits used, unsigned notes and lab cases; writes work and show up in reports. It never talks to real Open Dental and refuses Open Dental keys. `/health` now includes `"fake"` (always `false` on the real gateway).
- **Reports:** `daysheet`, `unscheduled_treatment` (hygiene left out by default; `reportDefaults` in the gateway config can set the office's list), `no_future_appointment`, `xray_history` (last BWX/FMX/pano/PA, the plan's frequency limit and next-covered date), `insurance_remaining` (an estimate), `unsigned_notes`. Reports now list their output columns.
- **Module presets:** `node gateway/cli.js new-key daysheet` (also `finder`, `voice`, `numbers`) prints a config entry with that module's narrowest permissions. Only Voice Charting may write.
- **`scripts/sync-core.js`** for module repos: copies `core/` at a released version (or a test build) into `vendor/opendental-core/` with `VERSION` and `CHECKSUMS`.
- The Windows gateway download leaves out the demo.
- **Lab tracker sync can send the patient number** (was 0.8.3): with `"sendPatNum": true` in `labSync` (Windows setup: `SEND_PATIENT_NUMBER=yes` in `settings.txt`), each case also carries Open Dental's PatNum so staff can find the patient. Off by default; date of birth, chart number and other Open Dental numbers are still never sent.

## 0.8.2 — 2026-11-14

- **Windows setup reads `settings.txt`:** fill in the keys and lab sync settings in Notepad before running `Setup.cmd`, and Setup uses them instead of asking. The only stop left is pasting a new shared secret into the tracker's `config.php`, and none if `SHARED_SECRET` is filled in. Values are checked: a key with a label or punctuation, an unknown lab number or a bad date makes Setup say why and ask instead. Once saved securely, the keys and secret are blanked out of `settings.txt`, and a copy without them is kept in `C:\OpenDentalGateway` for next time. On later runs, `SYNC_START_DATE=today` keeps the start date already saved.

## 0.8.1 — 2026-11-14

- **Windows setup:** each Open Dental key is entered in a small pop-up window, where Ctrl+V and right-click → Paste work normally and a **Show** box lets you check it. Paste in PowerShell's hidden prompt didn't work in some windows. The console prompt remains as a fallback.
- CI checks the setup script under Windows PowerShell 5.1.

## 0.8.0 — 2026-11-14 (test builds only)

- **Lab tracker sync** (gateway): keeps a web-hosted lab tracker in step with Open Dental's lab cases. Cases added in Open Dental appear in the tracker (patient as "J. Smith" or "J.S." only; no DOB, chart number or Open Dental record numbers); when every step is done Open Dental's case is marked Checked and the seat appointment gets a "ready to deliver" note; for outside labs the tracker's sent date marks the case Sent. Office-initiated over HTTPS, signed with a shared secret (HMAC-SHA256, 5-minute window, replay protection); every write is read back. Off unless `labSync` is configured. See `docs/lab-tracker-sync.md`.
- Gateway CLI: `new-secret` and `lab-sync [--dry-run]`. A gateway can run with only the lab sync and no apps.
- New report `lab_cases_for_sync`.
- **Windows setup:** new download `opendental-gateway-windows-<version>.zip`. Extract it and double-click `Setup.cmd`: it installs the gateway with its own Node.js (checksum-verified), asks for and tests the Open Dental keys, sets up the lab tracker sync (lab list, shared secret copied for config.php, preview before sending), and runs the gateway at startup. Run it again to change settings or update. Pasted keys are cleaned of spaces, line breaks, quotes and invisible characters; if a key still looks wrong, Setup says why without showing it and offers to show the typing. Guide: `docs/install-gateway-windows.md`.
- `.env` and config files saved by Notepad with a byte-order mark now load.

## 0.7.0 — 2026-11-14

Fixes and gaps found in live testing.

- **Fix:** `od_update_planned_procedure` didn't change priority. Open Dental's procedure update ignores the text `priority`/`dxName` fields; the connector now resolves priority and diagnosis names to their definition numbers on every create and update. `"none"` clears a priority.
- **Every write is read back.** Procedures, plan items, tooth markings, lab cases, appointments and commlogs are re-read after saving; if Open Dental didn't apply a change, the tool fails with "did not apply … Treat this change as NOT made" instead of reporting success.
- **Treatment-plan order:** new `od_set_treatment_plan_priorities` sets plan-item priorities for groups of procedures in one confirmed call (validated before any change). `od_add_to_treatment_plan` updates the priority of procedures already on the plan instead of failing. Procedure priority and plan-item priority are kept in sync by default.
- **Lab cases:** `od_update_lab_case_status` takes `overwrite: true` to replace a recorded date; `od_update_lab_case` can unlink an appointment or planned appointment; `od_mark_lab_cases_received` takes `received_date` and `overwrite_received` to re-date cases (preview shows old and new dates). New report `lab_cases_received_on_appointment_date`.
- **Schedule:** `od_find_open_slots` removes or trims slots that overlap blockouts and lists them; `od_break_appointment` takes `break_type` (Missed → D9986, Cancelled → D9987, when set up in Appts Preferences) and only breaks Scheduled appointments; reschedule notes the placeholder-time quirk.
- Docs: Open Dental API behaviors found in live testing (priority on update, broken-appointment adjustment, blockouts, placeholder times, `REPEAT()`).

## 0.6.0 — 2026-11-14

- **Procedure status** (needs **Allow chart changes**):
  - `od_chart_procedure`: chart a procedure as complete, existing (current or other provider), referred, or condition, with tooth, surfaces, date, diagnosis, optional appointment and note.
  - `od_set_procedure_status`: complete a planned procedure or move it between planned, existing, referred and condition. Completed and deleted procedures are never changed. Completing reports that the fee posted.
- **Tooth chart**: `od_get_tooth_chart` (missing, hidden, primary positions, movements) and `od_set_tooth_status` (missing / not missing, hidden / not hidden, primary / permanent; letters A-T map to permanent positions 4-13 and 20-29; already-correct teeth skipped; only the named patient's markings are removed).
- od-clinical skill covers completing work, existing restorations, referrals, conditions and the tooth chart.

## 0.5.0 — 2026-11-14

- **Lab cases** in the Claude connector (7 new tools): list labs with turnaround times; a patient's or appointment's lab cases; an open-case board with overdue and seat-risk flags; create a lab case (optionally linked to the seat appointment, due date from a lab turnaround, mark sent); mark sent, received or checked in order; update due date, instructions, seat appointment, lab, fee or invoice. Changes use the **Allow schedule changes** setting. Nothing deletes a lab case.
- **Lab case cleanup** (`od_mark_lab_cases_received`): marks old cases received using their linked appointment's date, only when that appointment is Complete and the case isn't already received, with an optional cutoff date; up to 50 per call; preview by default; stops on Open Dental errors.
- New reports: `lab_cases_open`, `lab_turnaround`, `lab_cases_unreceived_completed` (also available to gateway apps).
- New **od-lab** skill. The od-schedule skill now notes two Open Dental behaviors found in live testing: API breaks don't add the office's broken-appointment procedure or adjustment, and slot search can include blockouts.

## 0.4.0 — 2026-11-14

- **Chart notes and treatment planning** in the Claude connector (15 new tools):
  - Read: progress notes, procedures, procedure notes, medical summary (allergies, medications, premedication, problems), treatment plans with their procedures, procedure-code lookup, treatment priorities and diagnoses.
  - Write (new **Allow chart changes** setting, off by default): visit group notes across the day's completed procedures, addenda to procedure or group notes, treatment-planned procedures (code, tooth, surfaces, range, priority, diagnosis, note), changing or removing planned procedures, creating and renaming treatment plans and grouping procedures into them.
  - Built-in limits: never signs; only appends to notes; group notes only cover completed procedures of the named patient; only treatment-planned procedures can be changed or removed; saved (presented) plans are left alone; every target is checked against the patient first.
- New **od-clinical** skill describing the office workflow (group notes for the day's completed procedures, the dentist decides and Claude records).
- "Allow changes" is now labeled **Allow schedule changes**.

## 0.3.1 — 2026-11-13

- **API plan setting** (`read-all`, `standard`, `enterprise`) for the connector and gateway, so cloud requests are paced to your Open Dental plan (1 per 5 s, 1 per s, 1 per 0.5 s). Gateway also accepts an exact `minIntervalMs`.
- **Per-app upload limit** in the gateway (`apps[].maxBodyBytes`), for apps that upload documents.
- Gateway answers oversized uploads with 413 instead of resetting the connection (fixes Windows clients).
- Docs: which Open Dental API plan you need for each feature, and a warning that Open Dental's user permissions don't restrict API changes.

## 0.3.0 — 2026-11-13

First public release.

- **Claude connector** as a Claude desktop extension (`opendental.mcpb`): 12 read tools and 6 change tools (changes off by default), built-in report catalog (`od_list_reports`, `od_run_report`), read-only custom SQL.
- **Claude plugin** with skills for schedule, patient lookup, billing/A-R and production/collections.
- **App gateway**: per-app keys and permissions, pass-through to the Open Dental API, built-in reports, optional read-only SQL, SSN redaction, rate limits, audit log, CORS allowlist, optional HTTPS.
- Shared core: no redirects, private-network-only http, strict ID/date validation, bounded retries honoring Retry-After, request pacing for the cloud API, response size limits.
- Zero-dependency build script and test suite.
