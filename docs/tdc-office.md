# TDC Office: the gateway for the office web apps

This is how the TDC Office modules (Daysheet, Treatment Finder, Voice Charting, Practice Numbers) reach Open Dental. The overall plan is in [TDC-Office-Plan](https://github.com/MULLET156/TDC-Office-Plan). This page covers this repo's part: the **demo gateway** with fake data, **gateway mode** for the shared `core/` code, **reports**, and **sync-core**.

```
 building and testing (laptop)  module ──► demo gateway ──► fake office                      /health "stage":"design", "fake":true
 in the office (TrueNAS)        module ──► gateway (127.0.0.1:8787) ──► the office's Open Dental     "stage":"live",   "fake":false
```

The same module code runs everywhere. Only its settings change (`TDC_STAGE`, `GATEWAY_URL`, `GATEWAY_KEY`). A module checks that the gateway's `/health` `"stage"` matches `TDC_STAGE` (`checkStage()`, at startup and every 5 minutes) and stops serving patient pages if it doesn't. The office apps and the live gateway run on the office TrueNAS box, inside the office ([truenas.md](truenas.md), Ryan 2026-11-27); outside use goes only through the Dashboard behind a Cloudflare Access sign-in. A gateway's stage is set in its config (`"stage": "design"`, or `STAGE=design` in the Windows setup's `settings.txt`); unset means live.

## The demo gateway (fake data)

It's the real gateway code in front of a made-up dental office: 48 invented patients (names like "Dana Applewood", phone numbers 555-01xx, emails @example.com), a full schedule **today** and for the next three weeks, past visits, planned treatment, insurance plans with annual maximums and x-ray frequency limits, insurance used this year, unsigned notes and lab cases. Dates move with the calendar, so there's always a schedule for today, even on a weekend.

- It **never talks to real Open Dental.** Its "Open Dental" is a fake one it starts itself, and it refuses to start if Open Dental keys are in its settings.
- Writes from Voice Charting (planning procedures, priorities, notes) work and show up in the reports. Everything starts over each day, and whenever the demo restarts.
- Each module has its own key and only the permissions it needs (`gateway/presets.js`).

### Try it on your Windows computer

You need Node.js 20 or newer (`node -v` in a terminal to check). Get it from [nodejs.org](https://nodejs.org) if needed.

1. Download this repository: on GitHub, **Code → Download ZIP**, then right-click the zip → **Extract All**. (Or `git clone https://github.com/MULLET156/opendental-claude.git`.)
2. In the extracted folder, double-click **start-demo.cmd**.
   (Or in a terminal in that folder: `npm run dev`.)
3. A window opens and shows something like:

   ```
   Demo gateway with FAKE DATA running at http://127.0.0.1:8787  (this computer only)
   Test keys (fake data only; never use them anywhere else):
     daysheet  odg_test_daysheet_key_0001
     ...
   ```

4. Open **http://127.0.0.1:8787/health** in your browser. You should see `"stage":"design"` and `"fake":true`.
5. Leave the window open while you try a module. Close it (or press Ctrl+C) to stop.

To fix "today" to a date: `npm run dev -- --today 2026-11-16`. For another port: `--port 8788`.

The demo gateway runs on your own computer only (the Hostinger copy was removed on 2026-11-25). Real data stays in the office: the modules get it from the gateway on TrueNAS ([truenas.md](truenas.md)).

## For module agents

### Settings

```
TDC_STAGE=design
GATEWAY_URL=http://127.0.0.1:8787        # npm run dev here, and the gateway on TrueNAS in the office
GATEWAY_KEY=odg_test_daysheet_key_0001  # npm run dev test key; on TrueNAS, the key from module-keys.txt
```

### Get the shared code

Copy [`scripts/sync-core.js`](../scripts/sync-core.js) into your repo as `scripts/sync-core.js`, then:

```
node scripts/sync-core.js 0.9.0                      # a released version (tag v0.9.0)
node scripts/sync-core.js 0.9.0-test.10              # a test build, before Ryan merges
node scripts/sync-core.js 0.9.0 --from ..\opendental-claude   # from a local copy
```

It replaces `vendor/opendental-core/` with `core/` from that version and writes `VERSION` and `CHECKSUMS`. Never edit the vendored files.

### Use it

```js
const { createClient } = require("./vendor/opendental-core/odclient");
const { checkStage } = require("./vendor/opendental-core/gateway-client");
const { runReport } = require("./vendor/opendental-core/reports");

const od = createClient({ gatewayUrl: process.env.GATEWAY_URL, gatewayKey: process.env.GATEWAY_KEY });
await checkStage(od, process.env.TDC_STAGE);   // at startup and every 5 minutes: the gateway's stage must match

const { rows } = await runReport(od, "daysheet", { date: "2026-11-16" });   // or od.runReport(...)
const patient = await od.request("GET", "/patients/1001");                   // Open Dental API, through the gateway
```

The connector's tools take this client unchanged, for example Voice Charting:

```js
const { buildClinicalTools } = require("./vendor/opendental-core/clinical-tools");
const tools = buildClinicalTools(od, { allowChartChanges: true });
// od_plan_procedure, od_set_treatment_plan_priorities, od_add_group_note ... all read back what they wrote, and never sign.
```

Errors are `ODError`s with `status` (401 bad key, 403 not allowed for this module, 404 not found, 501 no fake data for that report yet) and a plain message.

### What each module may do

| Module | Open Dental | Reports |
|---|---|---|
| daysheet | read appointments, patients, providers, operatories, procedures, lab cases | daysheet, xray_history, unscheduled_treatment, insurance_remaining, lab_cases_open, patient_treatment_plan, operatories |
| finder | read patients, appointments, providers, carriers | unscheduled_treatment, no_future_appointment, insurance_remaining, xray_history, recall_overdue, patient_treatment_plan, patient_recall |
| voice | read the chart, procedure default notes and Auto Notes; plan procedures, priorities, status, notes, group notes, treatment plans, tooth chart, Treatment Notes box | patient_treatment_plan, unsigned_notes, daysheet, tooth_numbering |
| numbers | providers | the 16 Practice Numbers reports below (read only) |
| lab | read lab cases, labs, turnarounds, appointments, patients, providers; create and update lab cases | lab_cases_open, lab_turnaround |
| supply, maintenance | nothing: they don't use Open Dental (`"opendental": "none"`) and get no key | |

The real gateway uses the same lists: `node gateway/cli.js new-key daysheet` prints a config entry with them.

## Reports for TDC Office

Run with `POST /v1/reports/<name>` and a JSON body `{"params": {...}}` (or `GET` with the params in the address). Every answer is `{ report, count, truncated, rows }`. `GET /v1/reports` lists what your key may run, with parameters and columns.

| Report | Parameters | Each row |
|---|---|---|
| `daysheet` | `date` (required), `provider`, `op`, `include_broken` | AptNum, AptDateTime, Time, Minutes, Status, PatNum, LName, FName, Preferred, Age, ProvNum, Provider, ProvHyg (0 when none), Hygienist, OpNum, OpName, OpOrder, IsHygiene, IsNewPatient, Confirmed, Procedures, ProcDescript, ScheduledFee |
| `daysheet_goals` | `date` (required) | ProvNum, Provider, IsHygienist, HourlyGoal, Hours, Goal, ScheduledProduction (one row per provider scheduled or with scheduled work that day) |
| `unscheduled_treatment` | `provider`, `codes`, `min_fee`, `min_total`, `hygiene_codes`, `include_hygiene`, `patients`, `limit` | PatNum, LName, FName, ProcNum, ProcCode, Descript, ToothNum, Surf, Fee, DateTP, Priority, PatientTotal, PatientOldestDateTP, AsOf |
| `no_future_appointment` | `last_visit_after`, `last_visit_before`, `provider`, `hygiene_codes`, `include_never_seen`, `limit` | PatNum, LName, FName, LastVisit, PlannedTotal, AsOf |
| `xray_history` | `patients` or `date` (one is required), `limit` | PatNum, LName, FName, Category (BWX, FMX, PANO), LastDate, Limit, NextCovered, CoveredNow, AsOf |
| `insurance_remaining` | `patients`, `carrier`, `min_remaining`, `limit` | PatNum, LName, FName, Carrier, BenefitYearStart, AnnualMax, Used, Remaining, IsEstimate (always true), AsOf |
| `unsigned_notes` | `days` (default 90) or `from`/`to`, `provider`, `count_only`, `limit` | ProcNum, PatNum, LName, FName, ProcDate, ProcCode, Provider (or one row `{UnsignedNotes}` with count_only) |

### Practice Numbers reports

These come from the **office Open Dental** through the gateway on TrueNAS ([truenas.md](truenas.md)); there is no fake data for most of them. A key with `"patientNames": "initials"` gets patients as LName and FInitial only (no PatNum, birthdate or contact details); `GET /v1/reports` shows the columns a key gets. The fake demo gateway answers only `production_by_provider`, `production_by_day`, `production_by_month`, `scheduled_production` and `new_patients`, and says so (501) for the rest. All take `from` and `to` (`yyyy-MM-dd`) unless noted.

| Report | Other parameters | Each row |
|---|---|---|
| `production_by_provider` | `clinic` | ProvNum, GrossProduction, ProcCount |
| `production_by_day` | `provider`, `clinic` | ProcDate, GrossProduction, ProcCount |
| `production_by_month` | `provider`, `clinic` | Month (`yyyy-MM`), ProvNum, GrossProduction, ProcCount |
| `production_by_code` | `limit` (25) | ProcCode, Descript, Qty, Production |
| `procedure_counts` | `codes` (required) | ProcDate, ProcCode, Descript, Qty |
| `adjustments_by_provider` | | ProvNum, Adjustments, AdjCount |
| `writeoffs_by_provider` | `basis` (`procedure` or `payment`) | ProvNum, WriteOffs |
| `patient_payments_by_provider` | | ProvNum, PatientPayments, SplitCount |
| `insurance_payments_by_provider` | | ProvNum, InsurancePayments |
| `collections_by_month` | | Month, PatientPayments, InsurancePayments, TotalCollections |
| `scheduled_production` | | AptDate, ProvNum, Appointments, ScheduledProduction |
| `new_patients` | | NewPatients |
| `ar_aging_totals` | none (no dates) | Bal_0_30, Bal_31_60, Bal_61_90, BalOver90, InsEst, BalTotal, CreditBalances |
| `ar_aging` | no dates; `guarantor`, `min_balance`, `limit` | PatNum, LName, FName, the four buckets, InsEst, BalTotal, PatPortion |
| `outstanding_claims` | no dates; `min_days`, `limit` | ClaimNum, PatNum, LName, FName, CarrierName, DateService, DateSent, DaysOut, ClaimFee, InsPayEst, ClaimType |
| `unsent_claims` | none | ClaimNum, PatNum, LName, FName, CarrierName, DateService, ClaimStatus, ClaimFee, ClaimType |

Net production = gross production + adjustments − write-offs. `ar_aging`, `outstanding_claims` and `unsent_claims` name patients: show them only after a tap and never on tiles.

Each report returns only the columns its planned pages show (SITE-OUTLINE.md), and never SSN, birthdate, address or phone. `daysheet` gives the patient's **age** on the appointment date (whole years), never the birthdate.

- **Goals** (`daysheet_goals`): `Goal` = Open Dental's provider **hourly production goal** × the provider's **scheduled hours** that day (provider schedule, `SchedType = 1`). `ScheduledProduction` is the office fees of that provider's procedures on the day's scheduled and complete appointments.
- **Insurance** `BenefitYearStart` follows the plan's renewal month (`MonthRenew`), so service-year plans start in their own month. The Treatment Finder gets a phone number from the patient lookup, only after a tap.

Notes:
- **Hygiene** is left out of `unscheduled_treatment`, and out of `no_future_appointment`'s planned total. Ryan's list (2026-11-16): D0120, D0140, D0150, D0210, D0272, D0274, D1110, D1120, D1206, D1208, D4341, D4342, D4346, D4355, D4910. To change it for every report at once, set `hygieneCodes` in the gateway config:
  ```json
  "hygieneCodes": ["D0120", "D0140", "D1110", "D1120", "D4910"]
  ```
- **X-ray limits** come from the primary plan's benefit table (frequency limitations by code or code group). `NextCovered` is the first date insurance should cover that x-ray again; `CoveredNow` is true when that's today or earlier, and null when there's no limit on file. It is not a live check with the insurer.
- **Insurance remaining** is an estimate: the primary plan's annual maximum minus what's recorded as paid or pending this benefit year.
- Dates are `yyyy-MM-dd`; `AsOf` is the Open Dental server's date when the report ran.
- Need something else? Open an issue in this repo titled **`Report request: <name>`** with the inputs and the rows you need. Build against fake data shaped like it meanwhile.

The SQL for these reports is checked by the tests for safety and shape, and the fake data mirrors it. Before the live stage, each new report gets one read-only run against the real Open Dental (test patient PatNum 8133 where a patient is needed) to confirm the SQL.
