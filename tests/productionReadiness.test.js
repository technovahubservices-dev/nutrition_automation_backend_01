const assert = require("node:assert/strict");
const { test, before, after } = require("node:test");
const { once } = require("node:events");
const exchange = require("express");
const jwt = require("jsonwebtoken");
const { connection, Types } = require("mongoose");
const browserCors = require("../middleware/browserCors");
const { confirmPlan, deletePlan } = require("../services/nutritionPlanActivation");
const Admin = require("../models/Admin");
const Customer = require("../models/Customer");
const NutritionPlan = require("../models/NutritionPlan");
const Schedule = require("../models/Schedule");

const customerId = new Types.ObjectId().toString();
const planId = new Types.ObjectId().toString();
const secondPlanId = new Types.ObjectId().toString();
const secret = "production-readiness-test-secret";
const authorization = "Bearer " + jwt.sign({ adminId: customerId, role: "admin" }, secret);
const fields = { time: "8AM", activity: "Breakfast", message: "Food", startDate: "2026-12-01", durationDays: 2 };
let server;
let baseUrl;

before(async () => {
  process.env.JWT_SECRET = secret;
  const app = exchange();
  app.use(browserCors({ NODE_ENV: "production", CORS_ALLOWED_ORIGINS: "https://staging.example.invalid,*" }));
  app.use(exchange.json());
  app.use("/api/schedules", require("../routes/scheduleRoutes"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

function fakeTransactions(t, failure) {
  const state = {
    plans: [{ _id: planId, customerId, status: "uploaded" }, { _id: secondPlanId, customerId, status: "uploaded" }],
    schedules: [{ planId: "old-plan", customerId, enabled: true }],
    history: ["historical-reminder"]
  };
  let lastTransaction = Promise.resolve();
  t.mock.method(connection, "transaction", callback => {
    const run = lastTransaction.then(async () => {
      const session = { draft: structuredClone(state) };
      const result = await callback(session);
      Object.assign(state, session.draft);
      return result;
    });
    lastTransaction = run.catch(() => {});
    return run;
  });

  t.mock.method(NutritionPlan, "findById", id => ({
    session: async session => session.draft.plans.find(plan => plan._id === id)
  }));
  t.mock.method(Customer, "updateOne", async (filter, update, { session, timestamps }) => {
    assert.equal(filter._id, customerId);
    assert.deepEqual(update, { $inc: { __v: 1 } });
    assert.equal(timestamps, false);
    assert.ok(session.draft);
    return { matchedCount: 1 };
  });
  t.mock.method(Schedule, "updateMany", async (filter, update, { session }) => {
    let modifiedCount = 0;
    for (const row of session.draft.schedules) {
      if (!row.enabled || (filter.planId && row.planId !== filter.planId)
          || (filter.customerId && row.customerId !== filter.customerId)) continue;
      Object.assign(row, update.$set);
      modifiedCount += 1;
    }
    return { modifiedCount };
  });
  t.mock.method(Schedule, "insertMany", async (rows, { session }) => {
    session.draft.schedules.push(...rows.map(row => ({ enabled: true, ...row })));
    if (failure === "insert") throw Error("simulated insert failure after a write");
    return rows;
  });
  t.mock.method(NutritionPlan, "findOneAndUpdate", async (filter, update, { session }) => {
    const row = session.draft.plans.find(item => item._id === filter._id && item.status === filter.status);
    if (!row) return null;
    Object.assign(row, update.$set);
    if (failure === "plan") throw Error("simulated plan failure after a write");
    return row;
  });
  t.mock.method(NutritionPlan, "findByIdAndDelete", async (id, { session }) => {
    const row = session.draft.plans.find(plan => plan._id === id);
    session.draft.plans = session.draft.plans.filter(plan => plan._id !== id);
    return row;
  });
  return state;
}

test("plan confirmation activates one plan, and deletion disables its schedules while retaining history", async t => {
  const state = fakeTransactions(t);
  const result = await confirmPlan(planId, [fields]);
  assert.equal(result.plan.status, "processed");
  assert.equal(state.schedules[0].enabled, false);
  assert.equal(state.schedules[1].enabled, true);
  assert.deepEqual(await deletePlan(planId), { deletedPlanId: planId, disabledSchedules: 1 });
  assert.equal(state.schedules.length, 2);
  assert.ok(state.schedules.every(schedule => !schedule.enabled));
  assert.deepEqual(state.history, ["historical-reminder"]);
});

for (const step of ["insert", "plan"]) {
  test("confirmation rolls back on " + step + " failure and preserves the prior active schedules", async t => {
    const state = fakeTransactions(t, step);
    const before = structuredClone(state);
    await assert.rejects(confirmPlan(planId, [fields]), /simulated/);
    assert.deepEqual(state, before);
  });
}

test("concurrent confirmations cannot activate the same plan twice or leave multiple plans active", async t => {
  const state = fakeTransactions(t);
  const results = await Promise.allSettled([confirmPlan(planId, [fields]), confirmPlan(planId, [fields])]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const rejected = results.find(result => result.status === "rejected");
  assert.equal(rejected.reason.status, 409);
  await Promise.all([confirmPlan(secondPlanId, [fields]), deletePlan(planId)]);
  assert.deepEqual(state.schedules.filter(row => row.enabled).map(row => row.planId), [secondPlanId]);
});

test("production CORS allows explicit origins and rejects wildcards, unlisted hosts and localhost", async t => {
  t.mock.method(Admin, "exists", async () => null);
  for (const origin of ["https://www.holistichealthnook.in", "https://staging.example.invalid"]) {
    const response = await fetch(baseUrl + "/api/schedules", {
      method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization" }
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
    assert.match(response.headers.get("access-control-allow-headers"), /authorization/i);
  }
  for (const origin of ["http://localhost:5173", "https://other.example.invalid", "*"]) {
    const response = await fetch(baseUrl + "/api/schedules", { headers: { Origin: origin } });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("access-control-allow-origin"), null);
  }
});

test("schedule writes validate references and timing, support once, and sanitize database failures", async t => {
  t.mock.method(Admin, "exists", async () => ({ _id: customerId }));
  const customer = t.mock.method(Customer, "exists", async () => null);
  const plan = t.mock.method(NutritionPlan, "exists", async filter => {
    assert.deepEqual(filter, { _id: planId, customerId });
    return null;
  });
  const insert = t.mock.method(Schedule, "create", async data => data);
  const post = (data = fields, id = customerId) => fetch(baseUrl + "/api/schedules/customer/" + id, {
    method: "POST", headers: { Authorization: authorization, "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });
  assert.equal((await post(fields, "invalid")).status, 400);
  assert.equal((await post({ ...fields, planId: "invalid" })).status, 400);
  assert.equal((await post()).status, 404);
  customer.mock.mockImplementation(async () => ({ _id: customerId }));
  assert.equal((await post({ ...fields, planId })).status, 400);
  for (const change of [{ time: "25:99" }, { time: "08:00-99:99 AM" }, { startDate: "2026-02-30" }, { durationDays: 0 }, { repeat: "weekly" }]) {
    assert.equal((await post({ ...fields, ...change })).status, 400);
  }
  assert.equal(insert.mock.callCount(), 0);
  plan.mock.mockImplementation(async () => ({ _id: planId }));
  const onceResponse = await post({ ...fields, planId, repeat: "once" });
  assert.equal(onceResponse.status, 201);
  assert.equal((await onceResponse.json()).schedule.repeat, "once");
  insert.mock.mockImplementation(async () => { throw Error("sensitive database exception"); });
  const failure = await post();
  assert.equal(failure.status, 500);
  assert.deepEqual(await failure.json(), { message: "Failed to create schedule" });
});
