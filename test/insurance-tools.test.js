"use strict";
// Insurance tools (issue #56) through the real gateway, against the demo Open Dental.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startDemoStack, TEST_KEYS } = require("../opendental-demo/stack");
const { createGatewayClient } = require("../core/gateway-client");
const { buildInsuranceTools } = require("../core/insurance-tools");

const TODAY = "2026-11-30";

async function setup(t, { allowWrites = true } = {}) {
  const s = await startDemoStack({ port: 0, odPort: 0, today: TODAY });
  t.after(() => s.close());
  const gw = createGatewayClient({ url: s.url, key: TEST_KEYS.dev });
  const tools = buildInsuranceTools(gw, { allowWrites, today: () => TODAY });
  const run = (name, args) => tools.find((x) => x.name === name).run(args);
  const o = s.office();
  return { s, gw, run, o };
}

const rejectsCode = (p, code, re) => assert.rejects(p, (e) => e.code === code && (!re || re.test(e.message)));

test("insurance tools: the list, schemas refuse unknown fields, and writes need allowWrites", async (t) => {
  const { run } = await setup(t, { allowWrites: false });
  const names = buildInsuranceTools({}).map((x) => x.name);
  assert.deepEqual(names, ["od_ins_find_plans", "od_ins_create_plan", "od_ins_update_plan", "od_ins_add_coverage", "od_ins_update_coverage", "od_ins_set_benefits", "od_add_commlog", "od_claim_set_note", "od_claim_mark_resend", "od_ins_mark_verified"]);
  for (const x of buildInsuranceTools({})) {
    assert.equal(x.inputSchema.additionalProperties, false, x.name);
    assert.equal(x.annotations.readOnlyHint, x.name === "od_ins_find_plans", x.name);
    assert.ok(!/delete|remove/i.test(x.name), x.name);
  }
  await rejectsCode(run("od_ins_create_plan", { carrier_name: "ZZ" }), "forbidden");
  await rejectsCode(run("od_ins_find_plans", { carrier_name: "Example", evil: 1 }), "bad_input", /unknown field "evil"/);
  const found = (await run("od_ins_find_plans", { carrier_name: "example ppo" })).results;
  assert.ok(found.length >= 2 && found.every((p) => p.CarrierName === "Example Dental PPO" && p.ElectID === "00001" && p.PatientsOnPlan >= 0));
  assert.ok((await run("od_ins_find_plans", { group_num: "fake-300" })).results.some((p) => p.PlanNum === 3));
});

test("insurance tools: create and update a plan, with expect", async (t) => {
  const { run, gw } = await setup(t);
  const made = (await run("od_ins_create_plan", { carrier_name: "ZZ Demo Carrier", elect_id: "99999", phone: "(800) 555-0199", group_name: "ZZ Group", group_num: "ZZ-1", month_renew: 7, plan_type: "ppo" })).results;
  assert.equal(made.createdCarrier, true);
  assert.deepEqual([made.plan.CarrierName, made.plan.GroupNum, made.plan.MonthRenew, made.plan.PlanType], ["ZZ Demo Carrier", "ZZ-1", 7, "p"]);
  await rejectsCode(run("od_ins_create_plan", { carrier_name: "zz demo carrier", group_num: "zz-1" }), "exists", /already has a plan with group number/);
  const second = (await run("od_ins_create_plan", { carrier_name: "ZZ Demo Carrier", elect_id: "99999", group_num: "ZZ-2" })).results;
  assert.equal(second.createdCarrier, false);
  assert.equal(second.CarrierNum, made.CarrierNum);
  await rejectsCode(run("od_ins_create_plan", { carrier_name: "ZZ", zip: "abc" }), "bad_input", /ZIP/);
  await rejectsCode(run("od_ins_create_plan", { carrier_name: "ZZ", state: "Oregon" }), "bad_input", /state/);

  // Update: expect required for each field; wrong expect = changed, nothing written.
  await rejectsCode(run("od_ins_update_plan", { plan_num: made.PlanNum, changes: { group_num: "ZZ-9" }, expect: {} }), "bad_input", /missing: group_num/);
  await rejectsCode(run("od_ins_update_plan", { plan_num: made.PlanNum, changes: { group_num: "ZZ-9" }, expect: { group_num: "ZZ-OLD" } }), "changed", /you saw "ZZ-OLD"/);
  assert.equal((await gw.request("GET", `/insplans/${made.PlanNum}`)).GroupNum, "ZZ-1");
  // Open Dental stores "(800) 555-0199" as "(800)555-0199": phones compare by digits (seen live).
  assert.equal((await gw.request("GET", `/carriers/${made.CarrierNum}`)).Phone, "(800)555-0199");
  const up = (await run("od_ins_update_plan", { plan_num: made.PlanNum, changes: { group_num: "ZZ-9", carrier_phone: "(800) 555-0100" }, expect: { group_num: "ZZ-1", carrier_phone: "(800) 555-0199" } })).results;
  assert.deepEqual([up.plan.GroupNum, up.carrier.Phone, up.patientsOnPlan], ["ZZ-9", "(800)555-0100", 0]);
  await rejectsCode(run("od_ins_update_plan", { plan_num: made.PlanNum, changes: { carrier_phone: "(800) 555-0111" }, expect: { carrier_phone: "(800) 555-0199" } }), "changed");
  // pat_num: refused unless the patient is on the plan.
  await rejectsCode(run("od_ins_update_plan", { plan_num: made.PlanNum, pat_num: 1001, changes: { group_name: "X" }, expect: { group_name: "ZZ Group" } }), "forbidden", /isn't on plan/);
});

test("insurance tools: add and update coverage, with ownership, order and relationship checks", async (t) => {
  const { run, o, gw } = await setup(t);
  const uninsured = o.patient.find((p) => p.PatStatus === 0 && !o.patplan.some((pp) => pp.PatNum === p.PatNum));
  const other = o.patient.find((p) => p.PatStatus === 0 && p.PatNum !== uninsured.PatNum && !o.patplan.some((pp) => pp.PatNum === p.PatNum));
  await rejectsCode(run("od_ins_add_coverage", { pat_num: uninsured.PatNum, plan_num: 1, subscriber_pat_num: other.PatNum, subscriber_id: "ZZ1", relationship: "Self", ordinal: 1 }), "bad_input", /"Self"/);
  await rejectsCode(run("od_ins_add_coverage", { pat_num: 99999999, plan_num: 1, subscriber_pat_num: 99999999, subscriber_id: "ZZ1", relationship: "Self", ordinal: 1 }), "not_found");
  await rejectsCode(run("od_ins_add_coverage", { pat_num: uninsured.PatNum, plan_num: 1, subscriber_pat_num: uninsured.PatNum, subscriber_id: "ZZ1", relationship: "Cousin", ordinal: 1 }), "bad_input");
  const cov = (await run("od_ins_add_coverage", { pat_num: uninsured.PatNum, plan_num: 1, subscriber_pat_num: uninsured.PatNum, subscriber_id: "ZZ1001", relationship: "Self", ordinal: 1, date_effective: "2026-01-01" })).results;
  assert.equal(cov.createdSubscriber, true);
  await rejectsCode(run("od_ins_add_coverage", { pat_num: uninsured.PatNum, plan_num: 1, subscriber_pat_num: uninsured.PatNum, subscriber_id: "zz1001", relationship: "Self", ordinal: 2 }), "exists");
  await rejectsCode(run("od_ins_add_coverage", { pat_num: uninsured.PatNum, plan_num: 2, subscriber_pat_num: uninsured.PatNum, subscriber_id: "ZZ2", relationship: "Self", ordinal: 1 }), "bad_input", /already has coverage .* as number 1/);
  // A family member on the same subscriber: the subscriber is found, not made again.
  const fam = (await run("od_ins_add_coverage", { pat_num: other.PatNum, plan_num: 1, subscriber_pat_num: uninsured.PatNum, subscriber_id: "ZZ1001", relationship: "Spouse", ordinal: 1 })).results;
  assert.deepEqual([fam.createdSubscriber, fam.InsSubNum], [false, cov.InsSubNum]);

  // Update: someone else's coverage is refused; expect checked; term date set and cleared.
  await rejectsCode(run("od_ins_update_coverage", { pat_num: other.PatNum, pat_plan_num: cov.PatPlanNum, changes: { ordinal: 2 }, expect: { ordinal: 1 } }), "forbidden", /doesn't belong/);
  await rejectsCode(run("od_ins_update_coverage", { pat_num: uninsured.PatNum, pat_plan_num: cov.PatPlanNum, changes: { subscriber_id: "ZZ7" }, expect: { subscriber_id: "WRONG" } }), "changed");
  const u = (await run("od_ins_update_coverage", { pat_num: uninsured.PatNum, pat_plan_num: cov.PatPlanNum, changes: { subscriber_id: "ZZ7", date_term: "2026-12-31", ordinal: 2 }, expect: { subscriber_id: "ZZ1001", date_term: "", ordinal: 1 } })).results;
  assert.deepEqual([u.SubscriberID, u.DateTerm, u.Ordinal], ["ZZ7", "2026-12-31", 2]);
  const u2 = (await run("od_ins_update_coverage", { pat_num: uninsured.PatNum, pat_plan_num: cov.PatPlanNum, changes: { date_term: "" }, expect: { date_term: "2026-12-31" } })).results;
  assert.equal(u2.DateTerm, "");
  // Nothing was ever deleted.
  assert.ok((await gw.request("GET", "/patplans", { params: { PatNum: uninsured.PatNum } })).some((x) => x.PatPlanNum === cov.PatPlanNum));
});

test("insurance tools: benefits are checked before any is saved; never deleted; plan level only", async (t) => {
  const { run, o, gw } = await setup(t);
  const before = (await gw.request("GET", "/benefits", { params: { PlanNum: 2 } })).length;
  const maxRow = o.benefit.find((b) => b.PlanNum === 2 && b.BenefitType === 5 && b.MonetaryAmt > 0);
  const otherPlan = o.benefit.find((b) => b.PlanNum === 1);
  // A bad second change stops the whole set.
  await rejectsCode(run("od_ins_set_benefits", { plan_num: 2, changes: [{ set: { benefit_type: "Deductible", coverage_level: "Family", monetary_amt: 150, time_period: "CalendarYear" } }, { benefit_num: otherPlan.BenefitNum, set: { percent: 10 }, expect: { percent: otherPlan.Percent } }] }), "forbidden", /isn't a plan-level benefit of plan 2/);
  assert.equal((await gw.request("GET", "/benefits", { params: { PlanNum: 2 } })).length, before, "nothing saved");
  await rejectsCode(run("od_ins_set_benefits", { plan_num: 2, changes: [{ benefit_num: maxRow.BenefitNum, set: { monetary_amt: 1500 }, expect: { monetary_amt: 999 } }] }), "changed");
  await rejectsCode(run("od_ins_set_benefits", { plan_num: 2, changes: [{ set: { percent: 50 } }] }), "bad_input", /needs benefit_type and coverage_level/);
  await rejectsCode(run("od_ins_set_benefits", { plan_num: 2, changes: [{ set: { benefit_type: "Limits", coverage_level: "Individual" } }] }), "bad_input");
  const r = (await run("od_ins_set_benefits", {
    plan_num: 2,
    changes: [
      { benefit_num: maxRow.BenefitNum, set: { monetary_amt: 1500 }, expect: { monetary_amt: maxRow.MonetaryAmt } },
      { set: { benefit_type: "Limitations", coverage_level: "None", proc_code: "D1110", quantity_qualifier: "NumberOfServices", quantity: 2, time_period: "CalendarYear" } },
    ],
  })).results;
  assert.equal(r.saved.length, 2);
  assert.ok(r.benefits.some((b) => b.BenefitNum === maxRow.BenefitNum && b.MonetaryAmt === 1500));
  assert.ok(r.benefits.some((b) => b.procCode === "D1110" && b.QuantityQualifier === "NumberOfServices" && b.Quantity === 2));
  assert.equal((await gw.request("GET", "/benefits", { params: { PlanNum: 2 } })).length, before + 1);
  assert.equal((await gw.runReport("insurance_coverage", { patient: o.patplan.find((pp) => o.inssub.find((s) => s.InsSubNum === pp.InsSubNum).PlanNum === 2).PatNum })).rows.find((x) => x.PlanNum === 2).AnnualMax, 1500);
});

test("insurance tools: commlog (Insurance type) and Open Dental's verification dates; insurance_verified takes the newer", async (t) => {
  const { run, o, gw } = await setup(t);
  const pp = o.patplan.find((x) => x.Ordinal === 1 && !(o.insverify || []).some((v) => v.FKey === x.PatPlanNum && v.DateLastVerified > "1880"));
  const c = (await run("od_add_commlog", { pat_num: pp.PatNum, note: "Benefits verified with the carrier (demo)." })).results;
  assert.equal(c.CommType, "Insurance");
  await rejectsCode(run("od_add_commlog", { pat_num: pp.PatNum, note: "x", comm_type: "Nope" }), "bad_input", /no commlog type "Nope"/);
  await rejectsCode(run("od_add_commlog", { pat_num: pp.PatNum, note: "x".repeat(2001) }), "bad_input", /too long/);

  const other = o.patient.find((p) => p.PatNum !== pp.PatNum);
  await rejectsCode(run("od_ins_mark_verified", { pat_num: other.PatNum, pat_plan_num: pp.PatPlanNum, kind: "enrollment" }), "forbidden");
  await rejectsCode(run("od_ins_mark_verified", { pat_num: pp.PatNum, pat_plan_num: pp.PatPlanNum, kind: "enrollment", date: "2027-01-01" }), "bad_input", /future/);
  const e = (await run("od_ins_mark_verified", { pat_num: pp.PatNum, pat_plan_num: pp.PatPlanNum, kind: "enrollment" })).results;
  assert.deepEqual([e.kind, e.DateLastVerified], ["enrollment", TODAY]);
  const b = (await run("od_ins_mark_verified", { pat_num: pp.PatNum, pat_plan_num: pp.PatPlanNum, kind: "benefits", date: "2026-11-20" })).results;
  assert.equal(b.DateLastVerified, "2026-11-20");
  const dates = (await gw.runReport("insurance_verify_dates", { patplans: [pp.PatPlanNum] })).rows[0];
  assert.deepEqual([dates.EnrollmentVerified, dates.BenefitsVerified], [TODAY, "2026-11-20"]);
  assert.equal((await gw.runReport("insurance_verified", { patients: [pp.PatNum] })).rows[0].LastVerified, TODAY);
  assert.equal((await gw.runReport("insurance_remaining", { patients: [pp.PatNum] })).rows[0].LastVerified, TODAY);
});

test("read-backs see past Open Dental's first 100 rows: >100 commlogs and >100 carriers (#71)", async (t) => {
  const { run, gw, o } = await setup(t);
  const { buildTools } = require("../core/tools");
  const pat = o.patient.find((p) => p.PatStatus === 0).PatNum;
  const already = o.commlog.filter((c) => c.PatNum === pat).length;
  // Seed straight into the demo (the gateway would rate-limit 250 setup requests).
  let cn = Math.max(...o.commlog.map((c) => c.CommlogNum), 300000);
  for (let i = already; i < 130; i++) o.commlog.push({ CommlogNum: ++cn, PatNum: pat, CommDateTime: "2025-01-01 09:00:00", CommType: 0, Mode_: 0, SentOrReceived: 0, Note: `Old note ${i} (demo)`, UserNum: 0 });
  const first = await gw.request("GET", "/commlogs", { params: { PatNum: pat } });
  assert.equal(first.length, 100, "the demo hands out 100 at a time, like Open Dental");
  // Insurance tool: the new commlog is on page 2 and is still found.
  const c = (await run("od_add_commlog", { pat_num: pat, note: "Benefits verified (demo, page 2)." })).results;
  assert.ok(c.CommlogNum > 0);
  // Schedule tool (Treatment Finder call notes) too.
  const tools = buildTools(gw, { allowWrites: true });
  const made = await tools.find((x) => x.name === "od_add_commlog").run({ pat_num: pat, note: "Call note (demo, page 2)." });
  assert.ok(made.verified);
  // 120 more carriers: the duplicate check still finds the newest one, so no second carrier is made.
  let car = Math.max(...o.carrier.map((x) => x.CarrierNum));
  for (let i = 0; i < 120; i++) o.carrier.push({ CarrierNum: ++car, CarrierName: `ZZ Filler Carrier ${i}`, Phone: "", ElectID: "", IsHidden: false });
  const p1 = (await run("od_ins_create_plan", { carrier_name: "ZZ Filler Carrier 119", group_num: "ZZ-P2" })).results;
  assert.equal(p1.createdCarrier, false, "found the existing carrier past the first 100");
  await rejectsCode(run("od_ins_create_plan", { carrier_name: "ZZ Filler Carrier 119", group_num: "zz-p2" }), "exists");
});
