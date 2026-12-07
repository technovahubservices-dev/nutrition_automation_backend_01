const assert = require("node:assert/strict");
const { test, before, after } = require("node:test");
const { once } = require("node:events");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const Customer = require("../models/Customer");
const Admin = require("../models/Admin");
const customerRoutes = require("../routes/customerRoutes");

const secret = "customer-questionnaire-test-secret";
const adminId = new mongoose.Types.ObjectId().toString();
const customerId = new mongoose.Types.ObjectId().toString();
const token = jwt.sign({ adminId, role: "admin" }, secret);
let server;
let baseUrl;

before(async () => {
  process.env.JWT_SECRET = secret;
  const app = express();
  app.use(express.json());
  app.use("/api/customers", customerRoutes);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}/api/customers`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

function authorize(t, active = true) {
  t.mock.method(Admin, "exists", async () => active ? { _id: adminId } : null);
}

function request(path, { method = "GET", body, bearer = token } = {}) {
  const headers = {};
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

const basePatient = { name: "Sample Patient", phone: "12345", whatsappNumber: "12345", active: true };

test("Customer model accepts legacy patients without questionnaire data", async () => {
  const legacy = new Customer(basePatient);
  assert.equal(legacy.healthAssessment, undefined);
  await legacy.validate();
});

test("Customer schema validates structured questionnaire fields and numeric bounds", async () => {
  const patient = new Customer({
    ...basePatient,
    healthAssessment: { date: new Date("2026-10-20T00:00:00.000Z"), age: 36, gender: "Female", weightKg: 62.5 },
  });
  await patient.validate();
  assert.equal(patient.healthAssessment.age, 36);
  assert.equal(patient.healthAssessment.weightKg, 62.5);

  const invalidPatient = new Customer({ ...basePatient, healthAssessment: { age: 121 } });
  await assert.rejects(invalidPatient.validate(), { name: "ValidationError" });
});

test("authorized patient creation accepts complete, partial, and absent questionnaires", async t => {
  authorize(t);
  const created = [];
  t.mock.method(Customer, "create", async data => {
    const patient = { _id: customerId, ...data };
    created.push(patient);
    return patient;
  });

  const complete = await request("/", { method: "POST", body: {
    ...basePatient,
    healthAssessment: { date: "2026-10-20", age: "36", gender: "Female", smokes: false, weightKg: "62.5" },
  } });
  assert.equal(complete.status, 201);
  assert.equal(created[0].healthAssessment.age, 36);
  assert.equal(created[0].healthAssessment.smokes, false);
  assert.equal(created[0].healthAssessment.weightKg, 62.5);
  assert.ok(created[0].healthAssessment.date instanceof Date);

  const partial = await request("/", { method: "POST", body: { ...basePatient, healthAssessment: { age: "28" } } });
  assert.equal(partial.status, 201);
  assert.deepEqual(Object.keys(created[1].healthAssessment), ["age"]);

  const absent = await request("/", { method: "POST", body: basePatient });
  assert.equal(absent.status, 201);
  assert.equal(Object.hasOwn(created[2], "healthAssessment"), false);
});

test("invalid questionnaire numbers and options are rejected without exposing answers", async t => {
  authorize(t);
  let createCalls = 0;
  t.mock.method(Customer, "create", async data => { createCalls++; return data; });
  for (const healthAssessment of [
    { age: "not a number" },
    { weightKg: -4 },
    { gender: "Prefer not to say" },
    { date: "2026-02-30" },
    { unknownMedicalField: "private" },
  ]) {
    const response = await request("/", { method: "POST", body: { ...basePatient, healthAssessment } });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { message: "Invalid patient or health assessment." });
  }
  assert.equal(createCalls, 0);
});

test("patient details returns saved questionnaire only to an active admin", async t => {
  authorize(t);
  const stored = { _id: customerId, ...basePatient, healthAssessment: { age: 36, healthConditions: "Patient supplied answer" } };
  t.mock.method(Customer, "findById", () => ({ select: async () => stored }));

  const unauthenticated = await request(`/${customerId}`, { bearer: null });
  assert.equal(unauthenticated.status, 401);
  const nonAdmin = jwt.sign({ adminId, role: "staff" }, secret);
  const forbidden = await request(`/${customerId}`, { bearer: nonAdmin });
  assert.equal(forbidden.status, 403);

  const response = await request(`/${customerId}`);
  assert.equal(response.status, 200);
  const returnedPatient = await response.json();
  assert.deepEqual(returnedPatient.healthAssessment, stored.healthAssessment);
  assert.equal(Object.hasOwn(returnedPatient, "deletionPending"), false);
  assert.equal(Object.hasOwn(returnedPatient, "documentOperationToken"), false);
  assert.equal(Object.hasOwn(returnedPatient, "documentOperationExpiresAt"), false);
});

test("patient listing excludes questionnaire answers from the list response", async t => {
  authorize(t);
  let projection;
  const patient = { _id: customerId, ...basePatient };
  t.mock.method(Customer, "find", filter => {
    assert.deepEqual(filter, { deletionPending: { $ne: true } });
    return {
    select(value) {
      projection = value;
      return { sort: async () => [patient] };
    },
    };
  });
  const response = await request("/");
  assert.equal(response.status, 200);
  assert.equal(projection, "-healthAssessment");
  assert.deepEqual(await response.json(), [patient]);
});

test("partial questionnaire updates use the existing patient endpoint and preserve unrelated answers", async t => {
  authorize(t);
  let update;
  const stored = { _id: customerId, ...basePatient, healthAssessment: { age: 36, goal: "Sleep better", smokes: false } };
  t.mock.method(Customer, "findOneAndUpdate", async (filter, changes) => {
    assert.deepEqual(filter, { _id: customerId, deletionPending: { $ne: true } });
    update = changes;
    return { ...stored, ...changes };
  });

  const response = await request(`/${customerId}`, { method: "PUT", body: { healthAssessment: { age: 37 } } });
  assert.equal(response.status, 200);
  assert.equal(update["healthAssessment.age"], 37);
  assert.equal(Object.hasOwn(update, "healthAssessment.goal"), false);
  assert.deepEqual(await response.json().then(({ customer }) => customer.healthAssessment), stored.healthAssessment);
});

test("null cannot erase an assessment, and later partial updates preserve other patient data", async t => {
  authorize(t);
  let stored;
  t.mock.method(Customer, "create", async data => {
    stored = { _id: customerId, ...structuredClone(data) };
    return stored;
  });
  t.mock.method(Customer, "findOneAndUpdate", async (filter, changes) => {
    assert.deepEqual(filter, { _id: customerId, deletionPending: { $ne: true } });
    for (const [path, value] of Object.entries(changes)) {
      if (path.startsWith("healthAssessment.")) {
        stored.healthAssessment ??= {};
        stored.healthAssessment[path.slice("healthAssessment.".length)] = value;
      } else {
        stored[path] = value;
      }
    }
    return structuredClone(stored);
  });

  const created = await request("/", { method: "POST", body: {
    ...basePatient,
    healthAssessment: { age: "36", goal: "Improve energy" },
  } });
  assert.equal(created.status, 201);
  const original = structuredClone(stored);

  const rejected = await request(`/${customerId}`, {
    method: "PUT",
    body: { healthAssessment: null, phone: "99999" },
  });
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { message: "Invalid patient or health assessment." });
  assert.deepEqual(stored, original);

  const partial = await request(`/${customerId}`, { method: "PUT", body: { healthAssessment: { age: 37 } } });
  assert.equal(partial.status, 200);
  assert.deepEqual(stored.healthAssessment, { age: 37, goal: "Improve energy" });
  assert.equal(stored.phone, basePatient.phone);

  stored = { _id: customerId, ...basePatient };
  const legacyUpdate = await request(`/${customerId}`, { method: "PUT", body: { phone: "54321" } });
  assert.equal(legacyUpdate.status, 200);
  assert.equal(stored.phone, "54321");
  assert.equal(Object.hasOwn(stored, "healthAssessment"), false);
});

test("existing patient edits without questionnaire fields keep working", async t => {
  authorize(t);
  let update;
  t.mock.method(Customer, "findOneAndUpdate", async (_filter, changes) => {
    update = changes;
    return { _id: customerId, ...basePatient, healthAssessment: { age: 36 }, ...changes };
  });
  const response = await request(`/${customerId}`, { method: "PUT", body: { phone: "54321" } });
  assert.equal(response.status, 200);
  assert.deepEqual(update, { phone: "54321" });
  assert.equal((await response.json()).customer.healthAssessment.age, 36);
});

test("conditional follow-up answers are cleared when their answer makes them inapplicable", async t => {
  authorize(t);
  let created;
  t.mock.method(Customer, "create", async data => { created = data; return { _id: customerId, ...data }; });
  const response = await request("/", { method: "POST", body: {
    ...basePatient,
    healthAssessment: { profession: "Employed", professionOther: "Old value", smokes: false, smokingPerDay: 4, gender: "Male", menstrualCycle: "Regular" },
  } });
  assert.equal(response.status, 201);
  assert.equal(created.healthAssessment.professionOther, "");
  assert.equal(created.healthAssessment.smokingPerDay, null);
  assert.equal(created.healthAssessment.menstrualCycle, null);
});
