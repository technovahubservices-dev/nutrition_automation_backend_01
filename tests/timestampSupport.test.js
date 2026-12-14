const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { once } = require("node:events");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const Admin = require("../models/Admin");
const Customer = require("../models/Customer");
const Schedule = require("../models/Schedule");
const customerRoutes = require("../routes/customerRoutes");
const scheduleRoutes = require("../routes/scheduleRoutes");

const secret = "timestamp-support-test-secret";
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
  app.use("/api/schedules", scheduleRoutes);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

function request(path) {
  return fetch(baseUrl + path, { headers: { Authorization: `Bearer ${token}` } });
}

test("Customer and Schedule schemas persist creation timestamps", () => {
  const customer = new Customer({ name: "Timestamp Patient", phone: "12345", whatsappNumber: "12345" });
  const schedule = new Schedule({
    customerId: new mongoose.Types.ObjectId(),
    time: "09:00 AM",
    activity: "Breakfast",
    message: "Have breakfast",
  });

  assert.ok(customer.schema.path("createdAt"));
  assert.ok(schedule.schema.path("createdAt"));
  assert.equal(customer.schema.options.timestamps, true);
  assert.equal(schedule.schema.options.timestamps, true);
});

test("customer list serializes createdAt", async t => {
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  const createdAt = new Date("2026-12-10T10:00:00.000Z");
  const customer = {
    _id: customerId,
    name: "Timestamp Patient",
    createdAt,
    toObject: () => ({ _id: customerId, name: "Timestamp Patient", createdAt }),
  };
  t.mock.method(Customer, "find", () => ({
    select: () => ({ sort: async () => [customer] }),
  }));

  const response = await request("/customers");
  assert.equal(response.status, 200);
  assert.equal((await response.json())[0].createdAt, createdAt.toISOString());
});

test("schedule list serializes each schedule's createdAt", async t => {
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  const createdAt = new Date("2026-12-11T10:00:00.000Z");
  const schedule = { _id: "schedule-one", customerId, time: "09:00 AM", createdAt };
  t.mock.method(Schedule, "find", () => ({ sort: async () => [schedule] }));

  const response = await request(`/schedules/customer/${customerId}`);
  assert.equal(response.status, 200);
  assert.equal((await response.json())[0].createdAt, createdAt.toISOString());
});
