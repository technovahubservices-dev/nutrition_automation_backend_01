const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Types } = require("mongoose");
const Schedule = require("../models/Schedule");
const Customer = require("../models/Customer");
const NutritionPlan = require("../models/NutritionPlan");
const ReminderLog = require("../models/ReminderLog");
const { catchUpWindowMs, findDueTime } = require("../services/reminderTiming");

const key = require.resolve("../services/scheduler");
const instant = new Date("2026-12-01T03:30:00Z");
const customerId = new Types.ObjectId();
const scheduleId = new Types.ObjectId();

function worker() {
  delete require.cache[key];
  return require(key).processSchedules;
}

function fixture(t, changes = {}) {
  const settings = {
    WHATSAPP_SEND_ENABLED: "true", WHATSAPP_REMINDER_CATCH_UP_MINUTES: "10",
    WHATSAPP_TOKEN: "dummy-token", WHATSAPP_PHONE_NUMBER_ID: "12345",
    GRAPH_API_VERSION: "v23.0", WHATSAPP_TEMPLATE_NAME: "hello_world"
  };
  const previous = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    delete require.cache[key];
  });
  t.mock.timers.enable({ apis: ["Date"], now: instant });
  const schedule = {
    _id: scheduleId, enabled: true, whatsappEnabled: true, startDate: "2026-12-01",
    durationDays: 3, time: "09:00", message: "Test reminder",
    customerId: { _id: customerId, active: true, whatsappOptIn: true, timezone: "Asia/Kolkata", whatsappNumber: "15550102030" },
    ...changes
  };
  const rows = [];
  const ready = (row, now) => row.status === "pending" && row.dispatchState === "queued"
    && row.nextAttemptAt <= now && row.expiresAt > now;
  t.mock.method(Schedule, "find", () => ({ populate: async () => [schedule].filter(item => item.enabled) }));
  t.mock.method(Schedule, "exists", async () => schedule.enabled);
  t.mock.method(Customer, "exists", async () => schedule.customerId.active && schedule.customerId.whatsappOptIn);
  t.mock.method(NutritionPlan, "exists", async () => false);
  t.mock.method(ReminderLog, "exists", async filter => rows.some(row =>
    String(row.scheduleId) === String(filter.scheduleId) && row.dateKey !== filter.dateKey.$ne));
  const create = t.mock.method(ReminderLog, "create", async occurrence => {
    if (rows.some(row => (occurrence.occurrenceKey && row.occurrenceKey === occurrence.occurrenceKey)
        || (String(row.scheduleId) === String(occurrence.scheduleId)
          && (row.dateKey === occurrence.dateKey || (row.onceOccurrence && occurrence.onceOccurrence))))) {
      throw Object.assign(Error("duplicate"), { code: 11000 });
    }
    const row = { ...occurrence, _id: new Types.ObjectId(), attemptCount: 0 };
    rows.push(row);
    return row;
  });
  const legacy = [];
  t.mock.method(ReminderLog, "find", filter => {
    if (filter.occurrenceKey) return { select: () => ({ populate: async () => legacy }) };
    return { sort: () => ({ limit: async () => rows.filter(row => ready(row, filter.nextAttemptAt.$lte)) }) };
  });
  const claim = t.mock.method(ReminderLog, "findOneAndUpdate", async (filter, update) => {
    assert.equal(filter.status, "pending");
    assert.equal(filter.dispatchState, "queued");
    assert.equal(filter.whatsappMessageId, null);
    const row = rows.find(item => item._id === filter._id && !item.whatsappMessageId
      && ready(item, filter.nextAttemptAt.$lte) && item.expiresAt > filter.expiresAt.$gt);
    if (!row) return null;
    Object.assign(row, update.$set);
    row.attemptCount += update.$inc.attemptCount;
    return { ...row };
  });
  t.mock.method(ReminderLog, "updateMany", async (filter, update) => {
    for (const row of rows) if (row.dispatchState === filter.dispatchState && row.status === filter.status
      && row.expiresAt <= filter.expiresAt.$lte) Object.assign(row, update.$set);
  });
  t.mock.method(ReminderLog, "updateOne", async (filter, update) => {
    const row = rows.find(item => item._id === filter._id && item.status === filter.status
      && item.dispatchState === filter.dispatchState && item.attemptCount === filter.attemptCount && !item.whatsappMessageId);
    if (!row) return;
    Object.assign(row, update.$set);
    for (const field of Object.keys(update.$unset || {})) delete row[field];
  });
  t.mock.method(ReminderLog, "recordProviderStatuses", async ([event]) => {
    const row = rows.find(item => event.callbackData === "nutricare-reminder:" + item._id);
    Object.assign(row, { status: event.status, whatsappMessageId: event.whatsappMessageId });
  });
  const fetch = t.mock.method(global, "fetch", async () => Response.json({ messages: [{ id: "wamid.synthetic" }] }));
  return { schedule, rows, legacy, create, claim, fetch, setTime: date => t.mock.timers.setTime(new Date(date).getTime()) };
}

test("catch-up is opt-in and bounded, and wall times follow customer timezones across dates and DST", () => {
  const eligible = () => true;
  assert.equal(catchUpWindowMs(), 5000);
  assert.equal(catchUpWindowMs("11"), 5000);
  assert.equal(catchUpWindowMs("10"), 600000);
  assert.equal(findDueTime("09:00", "Asia/Kolkata", instant, 5000, eligible).dateKey, "2026-12-01");
  assert.equal(findDueTime("09:00", "America/New_York", instant, 5000, eligible), undefined);
  const midnight = new Date("2026-12-01T00:02:00Z");
  assert.equal(findDueTime("23:58", "UTC", midnight, 600000, eligible).dateKey, "2026-11-30");
  assert.equal(findDueTime("23:52", "UTC", midnight, 600000, eligible), undefined);
  assert.equal(findDueTime("02:30", "America/New_York", new Date("2026-03-08T07:03:00Z"), 600000, eligible), undefined);
  for (const time of ["2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z"]) {
    assert.equal(findDueTime("01:30", "America/New_York", new Date(time), 5000, eligible).dateKey, "2026-11-01");
  }
});

test("a missed reminder is queued and recovers on restart without repeating an already-sent reminder", async t => {
  const state = fixture(t);
  state.setTime("2026-12-01T03:33:00Z");
  state.claim.mock.mockImplementationOnce(async () => null);
  await worker()();
  assert.equal(state.rows[0].dispatchState, "queued");
  assert.equal(state.fetch.mock.callCount(), 0);
  process.env.WHATSAPP_REMINDER_CATCH_UP_MINUTES = "0";
  state.setTime("2026-12-01T03:34:00Z");
  await worker()();
  assert.equal(state.rows[0].status, "sent");
  await worker()();
  assert.equal(state.rows.length, 1);
  assert.equal(state.fetch.mock.callCount(), 1);
});

test("overlapping ticks and separate workers dispatch one occurrence", async t => {
  const state = fixture(t);
  const first = worker();
  const second = worker();
  await Promise.all([first(), first(), second()]);
  assert.equal(state.create.mock.callCount(), 2);
  assert.equal(state.rows.length, 1);
  assert.equal(state.fetch.mock.callCount(), 1);
});

test("global switch, opt-out, once recurrence and missing source plans gate dispatch", async t => {
  const state = fixture(t, { repeat: "once" });
  const run = worker();
  process.env.WHATSAPP_SEND_ENABLED = "false";
  await run();
  assert.equal(state.create.mock.callCount(), 0);
  process.env.WHATSAPP_SEND_ENABLED = "true";
  state.schedule.customerId.whatsappOptIn = false;
  await run();
  assert.equal(state.create.mock.callCount(), 0);
  state.schedule.customerId.whatsappOptIn = true;
  state.schedule.planId = new Types.ObjectId();
  await run();
  assert.equal(state.fetch.mock.callCount(), 0);
  state.schedule.planId = undefined;
  await run();
  assert.equal(state.fetch.mock.callCount(), 1);
  state.setTime("2026-12-02T03:30:00Z");
  state.schedule.startDate = "2026-12-02";
  await run();
  assert.equal(state.fetch.mock.callCount(), 1);
});

test("a replacement nutrition plan cannot resend the same patient, date, activity and local time", async t => {
  const state = fixture(t, { activity: "Breakfast", planId: new Types.ObjectId() });
  NutritionPlan.exists.mock.mockImplementation(async () => true);
  await worker()();
  assert.equal(state.fetch.mock.callCount(), 1);
  state.schedule._id = new Types.ObjectId();
  state.schedule.planId = new Types.ObjectId();
  state.schedule.time = "09:00 AM";
  await worker()();
  assert.equal(state.rows.length, 1);
  assert.equal(state.fetch.mock.callCount(), 1);
});

test("a retained pre-upgrade reminder blocks the same plan slot during rollout", async t => {
  const state = fixture(t, { activity: "Breakfast", planId: new Types.ObjectId() });
  state.legacy.push({ scheduleId: { planId: new Types.ObjectId(), activity: "Breakfast", time: "09:00 AM" } });
  NutritionPlan.exists.mock.mockImplementation(async () => true);
  await worker()();
  assert.equal(state.rows.length, 0);
  assert.equal(state.fetch.mock.callCount(), 0);
});

test("only confirmed throttling is retried, once and after Retry-After, while ambiguous sends remain attempted", async t => {
  const state = fixture(t);
  const run = worker();
  state.fetch.mock.mockImplementationOnce(async () => Response.json(
    { error: { code: 130429 } }, { status: 429, headers: { "Retry-After": "90" } }
  ));
  await run();
  assert.equal(state.rows[0].dispatchState, "queued");
  assert.equal(+state.rows[0].nextAttemptAt, +instant + 90_000);
  state.setTime("2026-12-01T03:31:00Z");
  await run();
  assert.equal(state.fetch.mock.callCount(), 1);
  state.fetch.mock.mockImplementationOnce(async () => Response.json({ error: { code: 131056 } }, { status: 429 }));
  state.setTime("2026-12-01T03:31:30Z");
  await worker()();
  assert.equal(state.rows[0].status, "failed");
  assert.equal(state.fetch.mock.callCount(), 2);
  state.fetch.mock.mockImplementationOnce(async () => { throw Error("synthetic timeout"); });
  state.setTime("2026-12-02T03:30:00Z");
  await run();
  assert.equal(state.rows[1].dispatchState, "attempted");
  state.setTime("2026-12-02T03:32:00Z");
  await worker()();
  assert.equal(state.rows[1].status, "pending");
  assert.equal(state.fetch.mock.callCount(), 3);
});
