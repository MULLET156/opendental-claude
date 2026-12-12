# TDC Office: the gateway for the office web apps

This is how the Dental Office Suite's modules (Daysheet, Treatment Finder, Treatment Planner, Smart Notes, Practice Numbers, Insurance, Lab Tracker) reach Open Dental. The suite and its plan are one repo, [dental-office-suite](https://github.com/MULLET156/dental-office-suite) (the plan is its `plan/` folder). This page covers this repo's part: the **demo Open Dental**, **gateway mode** for the shared `core/` code, **reports**, and **sync-core**.

```
 building and testing     module ──► gateway ──► demo Open Dental (opendental-demo, invented practice)   /health "opendental":"demo"
 in the office (TrueNAS)  module ──► gateway ──► the office's Open Dental                               /health "opendental":"real"
                                                 (or the demo, when the Dashboard chooses it)
```

The same module code and the same gateway run everywhere; only what the gateway is connected to changes. **The gateway works out demo or real by itself** (the demo marks every answer `X-TDC-OpenDental: demo`); nobody types it. On laptops, in tests and in CI a module runs with `TDC_DEMO_ONLY=on`: `checkDemoOnly()` (at startup and every 5 minutes) then refuses to serve patient pages unless the gateway says `"demo"`. In the office `TDC_DEMO_ONLY` is unset, and the Dashboard shows a **Demo data** badge whenever the gateway is on the demo (`plan/CONTRACT.md` §1). The office apps and the gateway run on the office TrueNAS box ([truenas.md](truenas.md)); outside use goes only to the Dashboard, through Tailscale (end-to-end encrypted, port 3443 only).

## The demo Open Dental

One invented practice that answers like Open Dental's API Service: about 75 patients (names like "Dana Applewood", phones 555-01xx/02xx, emails @example.com), a full schedule **today** and the next three weeks, planned treatment, insurance plans and benefits, x-ray history, lab cases, three providers, and two years of production, claims, payments, adjustments, balances and recalls. **Every report** has an answer, in the real report's columns. Writes (notes, plans, priorities, procedure status, tooth chart, lab cases) work and are kept until a reset. Details: [opendental-demo/README.md](../opendental-demo/README.md).

- **In the office** it's the Docker image `ghcr.io/mullet156/opendental-demo` (port 30223), part of the one-file install; the Dashboard's **Try it with the demo database** points the gateway at it, and **Reset demo data** starts it over.
- **On the computer where you build a module** it's one command, below.

### Run it on your own computer (Windows)

You need Node.js 20 or newer (`node -v` in a terminal to check). Get it from [nodejs.org](https://nodejs.org) if needed.

1. Download this repository: on GitHub, **Code → Download ZIP**, then right-click the zip → **Extract All**. (Or `git clone https://github.com/MULLET156/opendental-claude.git`.)
2. In the extracted folder, double-click **start-demo.cmd**. (Or in a terminal in that folder: `npm run demo`.)
3. A window opens and shows something like:

   ```
   The DEMO Open Dental (an invented practice, no real patients) and the gateway are running
   on this computer only.
     Gateway:            http://127.0.0.1:8787   (its /health says "opendental": "demo")
     Demo Open Dental:   http://127.0.0.1:30223/api/v1
   Test keys (open only this demo; never use them anywhere else):
     daysheet  odg_test_daysheet_key_0001
     ...
   ```

4. Open **http://127.0.0.1:8787/health** in your browser. You should see `"opendental":"demo"`.
5. Leave the window open while you try a module. Close it (or press Ctrl+C) to stop.

It's the **real gateway** in front of the demo, connected the same way as in the office. Each module has its own test key with only the permissions it needs (`gateway/presets.js`). What you write is kept in the `demo-data` folder; `npm run demo -- --fresh` starts over. To fix "today": `--today 2026-11-16`. Other ports: `--port 8788 --od-port 30224`.

## For module agents

### Settings

```
TDC_DEMO_ONLY=on                         # laptops, tests, CI (leave it unset in the office)
GATEWAY_URL=http://127.0.0.1:8787        # npm run demo here, and the gateway on TrueNAS in the office
GATEWAY_KEY=odg_test_daysheet_key_0001  # npm run demo test key; in the office, the key the Dashboard gives the module
```

`TDC_STAGE` is retired. During the switch-over `TDC_STAGE=design` still counts as `TDC_DEMO_ONLY=on`, and `live` as unset.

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
const { checkDemoOnly } = require("./vendor/opendental-core/gateway-client");
const { runReport } = require("./vendor/opendental-core/reports");

const od = createClient({ gatewayUrl: process.env.GATEWAY_URL, gatewayKey: process.env.GATEWAY_KEY });
const h = await checkDemoOnly(od, process.env);  // at startup and every 5 minutes; h.opendental is "demo" or "real"

const { rows } = await runReport(od, "daysheet", { date: "2026-11-16" });   // or od.runReport(...)
const patient = await od.request("GET", "/patients/1001");                   // Open Dental API, through the gateway
```

The connector's tools take this client unchanged, for example Treatment Planner:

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
| voice (Treatment Planner, id `planner`) | read the chart, procedure default notes and Auto Notes; plan procedures, priorities, status, notes, group notes, treatment plans, tooth chart, Treatment Notes box | patient_treatment_plan, unsigned_notes, daysheet, tooth_numbering |
| notes (Smart Notes) | read the chart, appointments, plans, notes and Auto Notes; write only the visit's group note and added procedure notes; never plans, charts or signs | daysheet, unsigned_notes, patient_treatment_plan, tooth_numbering, procedure_buttons |
| numbers | providers | the 16 Practice Numbers reports below (read only) |
| lab | read lab cases, labs, turnarounds, appointments, patients, providers; create and update lab cases; actions `lab_ready_note`, `lab_sync_keys` | lab_cases_open, lab_turnaround, lab_cases_for_sync |
| insurance | read patients, appointments and insurance; add and update carriers, plans, subscribers, coverage, benefits and verifications, add commlogs; never deletes, no claims or payments | insurance_coverage, insurance_benefits, insurance_verified and the other insurance reports |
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

These come from the **office Open Dental** through the gateway on TrueNAS ([truenas.md](truenas.md)), and from the demo Open Dental when building. A key with `"patientNames": "initials"` gets patients as LName and FInitial only (no PatNum, birthdate or contact details); `GET /v1/reports` shows the columns a key gets. All take `from` and `to` (`yyyy-MM-dd`) unless noted.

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
