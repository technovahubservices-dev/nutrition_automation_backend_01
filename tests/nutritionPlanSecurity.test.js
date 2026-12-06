const assert = require("node:assert/strict");
const { once } = require("node:events");
const { after, before, test } = require("node:test");
const express = require("express");
const jwt = require("jsonwebtoken");
const { Types } = require("mongoose");
const XLSX = require("xlsx");
const Admin = require("../models/Admin");
const Customer = require("../models/Customer");
const NutritionPlan = require("../models/NutritionPlan");
const { MAX_UPLOAD_BYTES, MAX_ROWS, MAX_WORKBOOK_BYTES } = require("../services/nutritionPlanLimits");

const adminId = new Types.ObjectId().toString();
const customerId = new Types.ObjectId().toString();
const secret = "local-upload-and-authorization-test-key";
let server;
let baseUrl;
let authorization;

before(async () => {
  process.env.JWT_SECRET = secret;
  authorization = "Bearer " + jwt.sign({ adminId, role: "admin" }, secret);
  const app = express();
  app.use("/api/auth", require("../routes/authRoutes"));
  app.use("/api/customers", require("../routes/customerRoutes"));
  app.use("/api/nutrition-plans", require("../routes/nutritionPlanRoutes"));
  app.use("/api/nutrition-plans", require("../routes/nutritionPlanUploadRoutes"));
  app.use("/api/schedules", require("../routes/scheduleRoutes"));
  app.use("/api/reminders", require("../routes/reminderRoutes"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = "http://127.0.0.1:" + server.address().port;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

function request(path, { method = "GET", body, token = authorization } = {}) {
  return fetch(baseUrl + "/api" + path, { method, body, headers: { Authorization: token } });
}

function form(name, contents, mime = "application/octet-stream") {
  const data = new FormData();
  data.append("customerId", customerId);
  data.append("file", new Blob([contents], { type: mime }), name);
  return data;
}

function upload(body) {
  return request("/nutrition-plans/upload", { method: "POST", body });
}

function mockUploadStore(t) {
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  t.mock.method(Customer, "findById", id => {
    assert.equal(id, customerId);
    return { select: async () => ({ _id: customerId }) };
  });
  return t.mock.method(NutritionPlan, "create", async data => ({ _id: new Types.ObjectId(), ...data }));
}

function workbook(format, rows) {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Plan");
  return XLSX.write(book, { bookType: format, type: "buffer", compression: true });
}

function pdf() {
  const stream = "BT /F1 12 Tf 72 720 Td (09:00 Breakfast - Fruit) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream"
  ];
  let doc = "%PDF-1.4\n";
  const offsets = objects.map((value, index) => {
    const offset = doc.length;
    doc += (index + 1) + " 0 obj\n" + value + "\nendobj\n";
    return offset;
  });
  const xref = doc.length;
  doc += "xref\n0 6\n0000000000 65535 f \n";
  for (const offset of offsets) doc += String(offset).padStart(10, "0") + " 00000 n \n";
  return doc + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
}

test("a previously issued JWT loses access to all sensitive route groups when the admin is deactivated", async t => {
  let active = true;
  t.mock.method(Admin, "exists", async filter => {
    assert.deepEqual(filter, { _id: adminId, role: "admin", active: true });
    return active ? { _id: adminId } : null;
  });
  const lookup = t.mock.method(Customer, "find", () => ({
    select: () => ({ sort: async () => [] }),
    sort: async () => [],
  }));
  assert.equal((await request("/customers")).status, 200);

  active = false;
  for (const [path, method] of [
    ["/auth/me", "GET"], ["/customers", "GET"], ["/customers", "POST"],
    ["/nutrition-plans", "GET"], ["/nutrition-plans/" + customerId, "DELETE"],
    ["/nutrition-plans/upload", "POST"], ["/nutrition-plans/" + customerId + "/confirm", "POST"],
    ["/schedules/customer/" + customerId, "GET"], ["/schedules/" + customerId, "DELETE"],
    ["/reminders/customer/" + customerId, "GET"]
  ]) {
    const response = await request(path, { method });
    assert.equal(response.status, 403, method + " " + path);
  }
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal((await request("/customers", { token: "" })).status, 401);
});

test("startup bootstrap preserves the existing admin's deactivation", async t => {
  const initializeAdmin = require("../utils/initAdmin");
  process.env.ADMIN_EMAIL = "bootstrap@example.invalid";
  process.env.ADMIN_PASSWORD = "synthetic-bootstrap-password";
  t.mock.method(Admin, "find", () => ({ select: async () => [{ _id: adminId }] }));
  const update = t.mock.method(Admin, "findByIdAndUpdate", async () => {});
  try {
    await initializeAdmin();
    assert.equal(update.mock.callCount(), 1);
    const [id, changes] = update.mock.calls[0].arguments;
    assert.equal(id, adminId);
    assert.equal(Object.hasOwn(changes.$set, "active"), false);
  } finally {
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
  }
});

test("the upload continues to parse real XLSX, XLS, CSV, and PDF fixtures", async t => {
  const create = mockUploadStore(t);
  const table = [["Time", "Activity", "Message"], ["09:00", "Breakfast", "Fruit"]];
  const fixtures = [
    ["plan.xlsx", workbook("xlsx", table)],
    ["plan.xls", workbook("biff8", table)],
    ["plan.csv", "Time,Activity,Message\n09:00,Breakfast,Fruit\n"],
    ["plan.pdf", pdf()]
  ];
  for (const [name, data] of fixtures) {
    const response = await upload(form(name, data));
    const body = await response.json();
    assert.equal(response.status, 201, name + " " + JSON.stringify(body));
    assert.deepEqual(body.preview, [{ time: "09:00", activity: "Breakfast", message: "Fruit" }]);
    assert.equal(body.plan.status, "uploaded");
  }

  const dayPlan = await upload(form("days.xlsx", workbook("xlsx", [
    ["Time", "Meal", "Day 1-2"], ["09:00", "Breakfast", "Fruit"]
  ])));
  assert.equal(dayPlan.status, 201);
  assert.deepEqual((await dayPlan.json()).preview[0].dayMessages, [
    { day: 1, message: "Day 1: Fruit" }, { day: 2, message: "Day 2: Fruit" }
  ]);
  assert.equal(create.mock.callCount(), 5);
});

test("upload rejects forged MIME types, extension mismatches, malformed inputs, and excess multipart data", async t => {
  const create = mockUploadStore(t);
  const pdfBytes = pdf();
  for (const data of [
    form("fake.xlsx", "Time,Activity\n09:00,Breakfast", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    form("fake.csv", pdfBytes, "text/csv"),
    form("fake.pdf", "Time,Activity\n09:00,Breakfast", "application/pdf"),
    form("fake.xls", workbook("xlsx", [["Time", "Activity"]])),
    form("fake.xlsx", workbook("xlsm", [["Time", "Activity"]]))
  ]) {
    assert.equal((await upload(data)).status, 415);
  }
  const conflictingZip = workbook("xlsx", [["Time", "Activity"], ["09:00", "Breakfast"]]);
  conflictingZip.writeUInt32LE(MAX_WORKBOOK_BYTES + 1, 22);
  assert.equal((await upload(form("bad-size.xlsx", conflictingZip))).status, 415);
  const malformed = await upload(form("broken.csv", "Private value,Wrong header\n09:00,Breakfast"));
  assert.equal(malformed.status, 422);
  assert.doesNotMatch(await malformed.text(), /Private value|stack/i);
  assert.equal((await upload(form("large.csv", Buffer.alloc(MAX_UPLOAD_BYTES + 1, 65)))).status, 413);
  const extraField = form("plan.csv", "Time,Activity\n09:00,Breakfast");
  extraField.append("extra", "unwanted");
  assert.equal((await upload(extraField)).status, 400);
  const extraFile = form("plan.csv", "Time,Activity\n09:00,Breakfast");
  extraFile.append("file", new Blob(["second"]), "second.csv");
  assert.equal((await upload(extraFile)).status, 400);
  assert.equal(create.mock.callCount(), 0);
});

test("upload rejects oversized sheet ranges and expanded workbook content before saving", async t => {
  const create = mockUploadStore(t);
  const rows = [["Time", "Activity"], ...Array.from({ length: MAX_ROWS }, () => ["09:00", "Breakfast"])];
  assert.equal((await upload(form("too-many-rows.xlsx", workbook("xlsx", rows)))).status, 413);
  assert.equal((await upload(form("too-many-rows.csv", rows.map(row => row.join(",")).join("\n")))).status, 413);

  const zip = XLSX.CFB.utils.cfb_new();
  XLSX.CFB.utils.cfb_add(zip, "oversized-entry.xml", Buffer.alloc(MAX_WORKBOOK_BYTES + 1, 65));
  const compressed = XLSX.CFB.write(zip, { fileType: "zip", type: "buffer", compression: true });
  assert.ok(compressed.length < MAX_UPLOAD_BYTES);
  assert.equal((await upload(form("oversized.xlsx", compressed))).status, 413);
  assert.equal(create.mock.callCount(), 0);
});
