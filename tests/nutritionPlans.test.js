const assert = require("node:assert/strict");
const { once } = require("node:events");
const { after, before, test } = require("node:test");
const express = require("express");
const jwt = require("jsonwebtoken");
const { Types, connection } = require("mongoose");
const Schedule = require("../models/Schedule");
const Admin = require("../models/Admin");
const Customer = require("../models/Customer");
const NutritionPlan = require("../models/NutritionPlan");
const nutritionPlanRoutes = require("../routes/nutritionPlanRoutes");

let server;
let baseUrl;
let authorization;

before(async () => {
  process.env.JWT_SECRET = "nutrition-plans-test-key";
  authorization = "Bearer " + jwt.sign({ adminId: new Types.ObjectId(), role: "admin" }, process.env.JWT_SECRET);
  const app = express();
  app.use("/api/nutrition-plans", nutritionPlanRoutes);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = "http://127.0.0.1:" + server.address().port + "/api/nutrition-plans";
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

function request(method, path = "", token = authorization) {
  return fetch(baseUrl + path, { method, headers: { Authorization: token } });
}

function mockPlans(t, rows) {
  t.mock.method(Admin, "exists", async () => ({ active: true }));
  const stored = new Map(rows.map(row => [String(row._id), row]));
  t.mock.method(NutritionPlan.collection, "find", () => ({
    toArray: async () => Array.from(stored.values(), row => ({ ...row }))
  }));
  t.mock.method(Customer.collection, "find", (filter, options) => {
    const ids = filter._id.$in.map(String);
    assert.deepEqual(options.projection, { name: 1, phone: 1, whatsappNumber: 1 });
    return {
      toArray: async () => ids.includes(String(patient._id)) ? [{ ...patient }] : []
    };
  });
  return stored;
}

const patient = {
  _id: new Types.ObjectId(), name: "Test Patient", phone: "15550102030", whatsappNumber: "15550102030"
};

function plan(fileName, reference = {}) {
  return { _id: new Types.ObjectId(), fileName, fileType: "pdf", ...reference };
}

test("list populates existing patients and safely presents every orphaned reference as null", async t => {
  const valid = plan("valid.pdf", { customerId: patient._id });
  const validString = plan("valid-string.pdf", { customerId: String(patient._id) });
  const missing = plan("missing.pdf");
  const empty = plan("null.pdf", { customerId: null });
  const invalid = plan("bad-id.pdf", { customerId: "invalid" });
  const embedded = plan("embedded.pdf", { customerId: { _id: patient._id } });
  const deleted = plan("deleted-patient.pdf", { customerId: new Types.ObjectId() });
  mockPlans(t, [valid, validString, missing, empty, invalid, embedded, deleted]);

  const response = await request("GET");
  assert.equal(response.status, 200);
  const rows = await response.json();
  const byId = new Map(rows.map(row => [row._id, row]));
  assert.equal(rows.length, 7);
  for (const fixture of [valid, validString]) {
    assert.deepEqual(byId.get(String(fixture._id)).customerId, {
      _id: String(patient._id), name: patient.name, phone: patient.phone, whatsappNumber: patient.whatsappNumber
    });
  }
  for (const fixture of [missing, empty, invalid, embedded, deleted]) {
    assert.equal(byId.get(String(fixture._id)).customerId, null);
  }
});

test("authenticated DELETE targets one MongoDB plan and it remains absent from a fresh GET", async t => {
  const target = plan("target.pdf", { customerId: patient._id });
  const sibling = plan("sibling.pdf", { customerId: patient._id });
  const stored = mockPlans(t, [target, sibling]);
  const session = new (class { inTransaction() { return true; } })();
  t.mock.method(connection, "transaction", callback => callback(session));
  const disable = t.mock.method(Schedule, "updateMany", async (filter, updates, options) => {
    assert.deepEqual(filter, { planId: String(target._id), enabled: true });
    assert.deepEqual(updates, { $set: { enabled: false } });
    assert.equal(options.session, session);
    return { modifiedCount: 1 };
  });
  const deletion = t.mock.method(NutritionPlan.collection, "findOneAndDelete", async (filter, options) => {
    assert.equal(options.session, session);
    assert.deepEqual(filter, { _id: target._id });
    const row = stored.get(String(filter._id)) || null;
    stored.delete(String(filter._id));
    return row;
  });
  const path = "/" + target._id;
  assert.equal((await request("DELETE", path, "")).status, 401);
  assert.equal((await request("DELETE", "/invalid")).status, 400);
  assert.equal(deletion.mock.callCount(), 0);
  assert.equal((await (await request("GET")).json()).length, 2);
  const deleted = await request("DELETE", path);
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { deletedPlanId: String(target._id), disabledSchedules: 1 });
  assert.equal(disable.mock.callCount(), 1);
  assert.equal(deletion.mock.callCount(), 1);

  const refreshed = await request("GET");
  assert.equal(refreshed.status, 200);
  const rows = await refreshed.json();
  assert.deepEqual(rows.map(row => row._id), [String(sibling._id)]);
  assert.equal(rows[0].customerId._id, String(patient._id));
  assert.equal((await request("DELETE", path)).status, 404);
});

test("database deletion errors return a failure and never acknowledge a deletion", async t => {
  t.mock.method(Admin, "exists", async () => ({ active: true }));
  t.mock.method(connection, "transaction", callback => callback({ inTransaction: () => true }));
  t.mock.method(NutritionPlan.collection, "findOneAndDelete", async () => {
    throw Error("private database details");
  });
  const response = await request("DELETE", "/" + new Types.ObjectId());
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { message: "Failed to delete nutrition plan" });
});
