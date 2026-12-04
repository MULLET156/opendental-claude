"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFakeOD } = require("./fake-od");
const { createClient } = require("../core/odclient");
const { buildMedicationTools } = require("../core/medication-tools");

async function setup(t, { allowChartChanges = true } = {}) {
  const od = await startFakeOD();
  t.after(() => od.close());
  const client = createClient({ baseUrl: od.url, developerKey: "dev1", customerKey: "cust1" });
  const tools = Object.fromEntries(buildMedicationTools(client, { allowChartChanges }).map((x) => [x.name, x]));
  const run = (name, args) => tools[name].run(args);
  // ShortQuery is a read (the RxCui lookup), sent as PUT.
  const writes = () => od.requests.filter((r) => r.method !== "GET" && !/\/queries\/ShortQuery/.test(r.url || r.path || ""));
  return { od, run, writes, tools };
}

test("medication tools: names and change markings", async (t) => {
  const { tools } = await setup(t);
  const changes = Object.values(tools).filter((x) => !x.annotations.readOnlyHint).map((x) => x.name).sort();
  assert.deepEqual(changes, [
    "od_add_patient_medication",
    "od_create_medication",
    "od_remove_patient_medication",
    "od_set_medication_hidden",
    "od_set_medication_notes",
    "od_update_patient_medication",
  ]);
  for (const x of Object.values(tools).filter((x) => !x.annotations.readOnlyHint)) assert.match(x.description, /^CHART CHANGE\./);
  assert.equal(tools.od_remove_patient_medication.annotations.destructiveHint, true);
});

test("reads: medication list with generic links, patient entries", async (t) => {
  const { run } = await setup(t, { allowChartChanges: false });
  const all = await run("od_list_medications", {});
  assert.equal(all.count, 3);
  const brand = all.results.find((m) => m.MedicationNum === 12);
  assert.equal(brand.is_generic, false);
  assert.equal(brand.generic_name, "Atorvastatin (Lipitor)");
  assert.equal(all.results.find((m) => m.MedicationNum === 13).hidden, true);
  assert.equal((await run("od_list_medications", { query: "lipitor", include_hidden: false })).count, 2);
  const mine = await run("od_get_patient_medications", { pat_num: 1 });
  assert.deepEqual(mine.results, [
    { MedicationPatNum: 81, PatNum: 1, MedicationNum: 11, medication: "Atorvastatin (Lipitor)", note: "10 mg", date_start: "2026-01-05", date_stop: "", discontinued: false, ProvNum: 0 },
  ]);
});

test("every medication change is refused while chart changes are off", async (t) => {
  const { run, writes } = await setup(t, { allowChartChanges: false });
  const calls = [
    ["od_create_medication", { med_name: "Lovastatin (Mevacor)" }],
    ["od_set_medication_hidden", { medication_num: 11, hidden: true }],
    ["od_set_medication_notes", { medication_num: 11, notes: "x" }],
    ["od_add_patient_medication", { pat_num: 1, medication_num: 11 }],
    ["od_update_patient_medication", { pat_num: 1, medication_pat_num: 81, note: "x" }],
    ["od_remove_patient_medication", { pat_num: 1, medication_pat_num: 81 }],
  ];
  for (const [name, args] of calls) await assert.rejects(run(name, args), /Allow chart changes/, name);
  assert.equal(writes().length, 0);
});

test("create: generic, brand linked to a generic, duplicates and bad links refused", async (t) => {
  const { run, writes, od } = await setup(t);
  const g = await run("od_create_medication", { med_name: "  Lovastatin   (Mevacor) ", notes: "Statin" });
  assert.equal(g.results.MedName, "Lovastatin (Mevacor)");
  assert.equal(g.results.is_generic, true);
  assert.match(g.verified, /Read back/);
  const b = await run("od_create_medication", { med_name: "Mevacor (Lovastatin)", generic_num: g.results.MedicationNum });
  assert.equal(b.results.GenericNum, g.results.MedicationNum);
  assert.equal(b.results.generic_name, "Lovastatin (Mevacor)");
  const before = writes().length;
  await assert.rejects(run("od_create_medication", { med_name: "atorvastatin (LIPITOR)" }), /already exists as medication 11/);
  await assert.rejects(run("od_create_medication", { med_name: "Lipitor 2", generic_num: 12 }), /itself a brand/);
  await assert.rejects(run("od_create_medication", { med_name: "X", generic_num: 999 }), /not found/);
  await assert.rejects(run("od_create_medication", { med_name: "X", generic_num: 11, notes: "n" }), /notes on generics only/);
  await assert.rejects(run("od_create_medication", { med_name: "   " }), /required/);
  assert.equal(writes().length, before);
  // An older Open Dental that ignores GenericNum must not look like success.
  od.state.ignoreGenericNum = true;
  await assert.rejects(run("od_create_medication", { med_name: "Altoprev (Lovastatin)", generic_num: g.results.MedicationNum }), /NOT made|linked it to itself/);
});

test("hide and show a medication, with read-back", async (t) => {
  const { run, od } = await setup(t);
  const r = await run("od_set_medication_hidden", { medication_num: 12, hidden: true });
  assert.equal(r.results.hidden, true);
  assert.match((await run("od_set_medication_hidden", { medication_num: 12, hidden: true })).note, /Already hidden/);
  od.state.ignoreMedPut = true;
  await assert.rejects(run("od_set_medication_hidden", { medication_num: 12, hidden: false }), /NOT made/);
  await assert.rejects(run("od_set_medication_hidden", { medication_num: 404, hidden: true }), /not found/);
  await assert.rejects(run("od_set_medication_hidden", { medication_num: 12, hidden: "yes" }), /true or false/);
});

test("patient entries: add, update, remove, with ownership checks", async (t) => {
  const { run, od, writes } = await setup(t);
  const added = await run("od_add_patient_medication", { pat_num: 1, medication_num: 12, note: "20 mg", date_start: "2026-12-01" });
  assert.equal(added.results.medication, "Lipitor (Atorvastatin)");
  assert.equal(added.results.date_start, "2026-12-01");
  const n = writes().length;
  await assert.rejects(run("od_add_patient_medication", { pat_num: 1, medication_num: 13 }), /hidden/);
  await assert.rejects(run("od_add_patient_medication", { pat_num: 1, medication_num: 11, date_start: "12/1/2026" }), /yyyy-MM-dd/);
  // Entry 82 belongs to patient 2.
  await assert.rejects(run("od_update_patient_medication", { pat_num: 1, medication_pat_num: 82, note: "x" }), /different patient/);
  await assert.rejects(run("od_remove_patient_medication", { pat_num: 1, medication_pat_num: 82 }), /different patient/);
  await assert.rejects(run("od_update_patient_medication", { pat_num: 1, medication_pat_num: 81 }), /Nothing to change/);
  assert.equal(writes().length, n);

  const up = await run("od_update_patient_medication", { pat_num: 1, medication_pat_num: 81, note: "40 mg", date_stop: "2026-12-01" });
  assert.equal(up.results.before.note, "10 mg");
  assert.equal(up.results.after.note, "40 mg");
  assert.equal(up.results.after.discontinued, true);
  od.state.ignoreMedPatPut = true;
  await assert.rejects(run("od_update_patient_medication", { pat_num: 1, medication_pat_num: 81, note: "x" }), /did not apply the note/);

  const gone = await run("od_remove_patient_medication", { pat_num: 1, medication_pat_num: added.results.MedicationPatNum });
  assert.equal(gone.results.removed.note, "20 mg");
  assert.ok(!od.state.medicationpats.some((x) => x.MedicationPatNum === added.results.MedicationPatNum));
  od.state.ignoreMedPatDelete = true;
  await assert.rejects(run("od_remove_patient_medication", { pat_num: 1, medication_pat_num: 81 }), /NOT made/);
});

test("notes: generics only, read back, unchanged notes left alone", async (t) => {
  const { run, od, writes } = await setup(t);
  const r = await run("od_set_medication_notes", { medication_num: 11, notes: " Statin for treatment of high cholesterol " });
  assert.equal(r.results.before, "Statin");
  assert.equal(r.results.after.Notes, "Statin for treatment of high cholesterol");
  // The brand (12) keeps its own copy of the note; the result says so.
  assert.deepEqual(r.brands_with_old_note, [{ MedicationNum: 12, MedName: "Lipitor (Atorvastatin)" }]);
  const n = writes().length;
  assert.match((await run("od_set_medication_notes", { medication_num: 11, notes: "Statin for treatment of high cholesterol" })).note, /already match/);
  await assert.rejects(run("od_set_medication_notes", { medication_num: 12, notes: "x" }), /is a brand.*medication 11/);
  await assert.rejects(run("od_set_medication_notes", { medication_num: 11, notes: 5 }), /must be text/);
  await assert.rejects(run("od_set_medication_notes", { medication_num: 11, notes: "x".repeat(1001) }), /too long/);
  assert.equal(writes().length, n);
  od.state.ignoreMedPut = true;
  await assert.rejects(run("od_set_medication_notes", { medication_num: 11, notes: "Other" }), /NOT made/);
});

test("RxCui: read from the medication table, because Open Dental's list leaves it out", async (t) => {
  const { run, od } = await setup(t, { allowChartChanges: false });
  od.state.rxcuis = { 11: 83367, 12: 153165 };
  const all = await run("od_list_medications", {});
  assert.equal(all.results.find((m) => m.MedicationNum === 11).RxCui, 83367);
  assert.equal(all.results.find((m) => m.MedicationNum === 12).RxCui, 153165);
  assert.equal(all.results.find((m) => m.MedicationNum === 13).RxCui, 0);
  assert.ok(od.requests.some((r) => /ShortQuery/.test(r.url || r.path || "")));
});

test("create: tool text asks for plain names, no parentheses", async (t) => {
  const { tools } = await setup(t);
  assert.match(tools.od_create_medication.description, /'Atorvastatin'/);
  assert.match(tools.od_create_medication.description, /'Lipitor'/);
  assert.doesNotMatch(tools.od_create_medication.description, /Generic \(Brand\)/);
});

test("RxCui: every entry gets its code, even past the rows one query answers", async (t) => {
  const { run, od } = await setup(t, { allowChartChanges: false });
  od.state.rxcuis = { 12: 153165 };
  for (let i = 0; i < 900; i++) {
    const n = 5000 + i;
    od.state.medications.push({ MedicationNum: n, MedName: "Test med " + i, GenericNum: n, Notes: "", RxCui: 0, IsHidden: "false" });
    od.state.rxcuis[n] = 700000 + i;
  }
  const last = await run("od_list_medications", { query: "Test med 899" });
  assert.equal(last.results.find((m) => m.MedicationNum === 5899).RxCui, 700899);
  const lipitor = await run("od_list_medications", { query: "lipitor" });
  assert.equal(lipitor.results.find((m) => m.MedicationNum === 12).RxCui, 153165);
});
