const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const http = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { once } = require("node:events");
const { before, after, test } = require("node:test");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const ReminderLog = require("../models/ReminderLog");
const Customer = require("../models/Customer");
const Admin = require("../models/Admin");
const Schedule = require("../models/Schedule");
const { processSchedules } = require("../services/scheduler");
const { sendWhatsAppMessage } = require("../services/whatsappService");

const webhookPath = "/api/whatsapp/webhook";
const sendPath = "/api/whatsapp/send";
const adminId = "000000000000000000000001";
const reminderId = "000000000000000000000002";
const messageId = "wamid.test_1";
const customerId = "000000000000000000000003";
const testNumber = "15550102030";
let server;
let productionStart;

before(async () => {
  // Keep dotenv and Multer startup isolated from the checkout and production credentials.
  const cwd = process.cwd();
  const scratch = mkdtempSync(join(tmpdir(), "nutricare-test-"));
  Object.assign(process.env, {
    DOTENV_CONFIG_QUIET: "true",
    PORT: "0",
    MONGODB_URI: "unused-test-uri",
    JWT_SECRET: "test-jwt-secret",
    WHATSAPP_SEND_ENABLED: "false",
    WHATSAPP_REMINDER_CATCH_UP_MINUTES: "0",
    WHATSAPP_WELCOME_ENABLED: "false",
    WHATSAPP_TOKEN: "test-meta-token",
    WHATSAPP_PHONE_NUMBER_ID: "12345",
    GRAPH_API_VERSION: "v23.0",
    WHATSAPP_TEMPLATE_NAME: "",
    WHATSAPP_TEMPLATE_LANGUAGE: "en_GB",
    WHATSAPP_REMINDER_TEMPLATE_MESSAGE_PARAMETER: "false",
    WHATSAPP_APP_SECRET: "test-webhook-secret",
    WHATSAPP_WEBHOOK_VERIFY_TOKEN: "test-verify-token",
    WHATSAPP_TEST_RECIPIENT_ALLOWLIST: "+1 (555) 010-2030"
  });

  // The normal server bootstrap runs against stubs. Test HTTP still uses Express.
  const bootstrapMocks = [
    ["../config/db", async () => productionStart.push("database")],
    ["../utils/initAdmin", async () => productionStart.push("admin")]
  ];
  const originals = bootstrapMocks.map(([modulePath, replacement]) => {
    const key = require.resolve(modulePath);
    require(modulePath);
    const original = require.cache[key].exports;
    require.cache[key].exports = replacement;
    return [key, original];
  });
  const scheduler = require("../services/scheduler");
  const startScheduler = scheduler.startScheduler;
  scheduler.startScheduler = () => productionStart.push("scheduler");
  productionStart = [];
  try {
    process.chdir(scratch);
    const { startServer } = require("../server");
    const indexMock = require("node:test").mock.method(ReminderLog, "createIndexes", async () => {
      productionStart.push("indexes");
    });
    try {
      process.env.WHATSAPP_SEND_ENABLED = "true";
      server = await startServer();
      await once(server, "listening");
    } finally {
      process.env.WHATSAPP_SEND_ENABLED = "false";
      indexMock.mock.restore();
    }
  } finally {
    scheduler.startScheduler = startScheduler;
    for (const [key, original] of originals) require.cache[key].exports = original;
    process.chdir(cwd);
    rmSync(scratch, { recursive: true, force: true });
  }
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

function request(method, path, { body, authorization, signature, extraHeaders } = {}) {
  const headers = { ...extraHeaders };
  if (body) Object.assign(headers, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  if (authorization) headers.Authorization = authorization;
  if (signature) headers["X-Hub-Signature-256"] = signature;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, method, path, headers }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function adminAuthorization() {
  return "Bearer " + jwt.sign({ adminId, role: "admin" }, process.env.JWT_SECRET);
}

function signatureFor(body) {
  return "sha256=" + createHmac("sha256", process.env.WHATSAPP_APP_SECRET).update(body).digest("hex");
}

function statusBody(statuses, phone = "12345") {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: phone }, statuses } }] }]
  }, null, 2);
}

function callback(status, timestamp, id = messageId, extra = {}) {
  return { id, status, timestamp: String(timestamp), ...extra };
}

function postStatuses(statuses, phone) {
  const body = statusBody(statuses, phone);
  return request("POST", webhookPath, { body, signature: signatureFor(body) });
}

// Test the actual Mongo update rules against staged reminder records without a live database.
function mockReminderUpdates(t, rows) {
  function matches(row, filter) {
    if (filter.$or) return filter.$or.some(branch => matches(row, branch));
    return Object.entries(filter).every(([key, expected]) => {
      if (key === "_id") return row._id === String(expected);
      if (expected?.$type === "date") return row[key] instanceof Date;
      return (row[key] ?? null) === expected;
    });
  }

  function evaluate(expression, original) {
    if (expression === "$$REMOVE") return undefined;
    if (typeof expression === "string" && expression.startsWith("$")) return original[expression.slice(1)];
    if (expression === null || typeof expression !== "object" || expression instanceof Date) return expression;
    const [operator, argument] = Object.entries(expression)[0];
    switch (operator) {
      case "$literal": return argument;
      case "$cond": return evaluate(evaluate(argument[0], original) ? argument[1] : argument[2], original);
      case "$in": return argument[1].includes(evaluate(argument[0], original));
      case "$ifNull": return evaluate(argument[0], original) ?? evaluate(argument[1], original);
      case "$min": return argument.map(value => evaluate(value, original)).reduce((a, b) => a <= b ? a : b);
      default: throw Error("Unexpected Mongo update operator " + operator);
    }
  }

  return t.mock.method(ReminderLog, "bulkWrite", async (operations, options) => {
    assert.equal(options.ordered, false);
    for (const { updateOne: { filter, update, timestamps } } of operations) {
      assert.equal(timestamps, false);
      const row = rows.find(item => matches(item, filter));
      if (!row) continue;
      const original = { ...row };
      for (const [field, expression] of Object.entries(update[0].$set)) {
        const value = evaluate(expression, original);
        if (value === undefined) delete row[field];
        else row[field] = value;
      }
    }
  });
}

test("production bootstrap verifies indexes before starting the existing scheduler", async () => {
  assert.deepEqual(productionStart, ["database", "admin", "indexes", "scheduler"]);
  assert.equal((await request("GET", "/")).status, 200);
});

test("webhook verifies the exact challenge and rejects an incorrect token", async () => {
  const challenge = "123456";
  const base = webhookPath + "?hub.mode=subscribe&hub.challenge=" + challenge + "&hub.verify_token=";
  assert.deepEqual(await request("GET", base + "test-verify-token"), { status: 200, text: challenge });
  assert.equal((await request("GET", base + "wrong")).status, 403);
});

test("GET and POST emit one safe webhook log per completed request", async t => {
  const logger = t.mock.method(console, "info", () => {});
  const verifyToken = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  const challenge = "789456123";
  const verificationUrl = webhookPath + "?hub.mode=subscribe&hub.challenge=" + challenge + "&hub.verify_token=";
  assert.equal((await request("GET", verificationUrl + verifyToken)).status, 200);
  assert.equal((await request("GET", verificationUrl + "wrong-token")).status, 403);

  const incoming = {
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: {
      metadata: { phone_number_id: "12345" },
      messages: [{ from: testNumber, text: { body: "private message text" } }]
    } }] }]
  };
  // Signing the whitespace and newlines ensures the mounted route receives the original bytes.
  const body = JSON.stringify(incoming, null, 2) + "\n";
  const signature = signatureFor(body);
  assert.equal((await request("POST", webhookPath, { body, signature })).status, 200);
  assert.equal((await request("POST", webhookPath, { body: body.trim(), signature })).status, 403);
  const invalidJson = "{broken";
  assert.equal((await request("POST", webhookPath, {
    body: invalidJson, signature: signatureFor(invalidJson)
  })).status, 400);
  assert.equal((await request("POST", webhookPath, {
    body, signature, extraHeaders: { "Content-Encoding": "gzip" }
  })).status, 415);
  assert.equal((await postStatuses([callback("delivered", 300, "wamid.log_test")], "other-sender")).status, 200);
  t.mock.method(ReminderLog, "bulkWrite", async () => { throw Error("private database details"); });
  assert.equal((await postStatuses([callback("delivered", 300)])).status, 503);

  const expected = [
    ["GET", "not_applicable", "verification", "accepted", 200],
    ["GET", "not_applicable", "verification", "rejected", 403],
    ["POST", "valid", "incoming_message", "accepted", 200],
    ["POST", "invalid", "unknown", "rejected", 403],
    ["POST", "valid", "unknown", "rejected", 400],
    ["POST", "not_checked", "unknown", "rejected", 415],
    ["POST", "valid", "message_status", "accepted", 200],
    ["POST", "valid", "message_status", "rejected", 503]
  ];
  assert.equal(logger.mock.callCount(), expected.length);
  for (const [index, call] of logger.mock.calls.entries()) {
    const [tag, line] = call.arguments;
    assert.equal(tag, "[WhatsApp webhook]");
    const { timestamp, ...fields } = JSON.parse(line);
    assert.equal(new Date(timestamp).toISOString(), timestamp);
    const [method, signatureValidation, eventType, outcome, status] = expected[index];
    assert.deepEqual(fields, { method, path: webhookPath, signatureValidation, eventType, outcome, status });
    for (const sensitive of [verifyToken, "wrong-token", challenge, signature, testNumber,
      "private message text", "private database details", "wamid.log_test",
      process.env.WHATSAPP_APP_SECRET, process.env.WHATSAPP_TOKEN]) {
      assert.equal(line.includes(sensitive), false);
    }
  }
});

test("webhook rejects missing, invalid and changed-body signatures", async t => {
  const writes = mockReminderUpdates(t, []);
  const body = statusBody([callback("delivered", 100)]);
  assert.equal((await request("POST", webhookPath, { body })).status, 403);
  assert.equal((await request("POST", webhookPath, { body, signature: "sha256=" + "0".repeat(64) })).status, 403);
  assert.equal((await request("POST", webhookPath, { body: body + " ", signature: signatureFor(body) })).status, 403);
  assert.equal(writes.mock.callCount(), 0);
});

test("valid signed webhook matches message IDs and records duplicate and out-of-order statuses safely", async t => {
  const row = { whatsappMessageId: messageId, status: "sent" };
  const other = { whatsappMessageId: "wamid.other", status: "pending" };
  mockReminderUpdates(t, [row, other]);
  assert.equal((await postStatuses([callback("delivered", 300)])).status, 200);
  assert.equal(row.status, "delivered");
  assert.equal((await postStatuses([callback("read", 400)])).status, 200);
  const read = { ...row };
  assert.equal((await postStatuses([callback("read", 400), callback("delivered", 300)])).status, 200);
  assert.deepEqual(row, read);
  assert.equal((await postStatuses([callback("sent", 200), callback("failed", 250, messageId, {
    errors: [{ message: "private provider text" }]
  }), callback("read", 450, "wamid.unknown")])).status, 200);
  assert.equal((await postStatuses([callback("read", 450, other.whatsappMessageId)], "999")).status, 200);
  assert.equal(row.status, "read");
  assert.equal(+row.sentAt, 200000);
  assert.equal(+row.deliveredAt, 300000);
  assert.equal(+row.readAt, 400000);
  assert.equal(+row.failedAt, 250000);
  assert.equal(row.failureReason, undefined);
  assert.equal(other.status, "pending");
});

test("webhook failure is sanitized, and a signed early callback can bind an attempted reminder", async t => {
  const row = { _id: reminderId, whatsappAttemptedAt: new Date(), status: "pending" };
  const legacy = { _id: customerId, status: "pending" };
  mockReminderUpdates(t, [row, legacy]);
  const callbackData = { biz_opaque_callback_data: "nutricare-reminder:" + reminderId };
  assert.equal((await postStatuses([
    callback("failed", 210, messageId, { ...callbackData, errors: [{ message: "private provider text" }] }),
    callback("read", 300, "wamid.legacy", { biz_opaque_callback_data: "nutricare-reminder:" + customerId })
  ])).status, 200);
  assert.equal(row.whatsappMessageId, messageId);
  assert.equal(row.status, "failed");
  assert.equal(row.failureReason, "Meta reported a WhatsApp delivery failure.");
  await postStatuses([callback("sent", 200)]);
  assert.equal(row.status, "failed");
  await postStatuses([callback("delivered", 220)]);
  assert.equal(row.status, "delivered");
  assert.equal(row.failureReason, undefined);
  assert.equal(legacy.status, "pending");
  assert.equal(legacy.whatsappMessageId, undefined);
});

test("webhook asks Meta to retry if the database write fails", async t => {
  t.mock.method(ReminderLog, "bulkWrite", async () => { throw Error("private database details"); });
  const response = await postStatuses([callback("delivered", 300)]);
  assert.equal(response.status, 503);
  assert.doesNotMatch(response.text, /private/);
});

test("sender defaults to disabled and performs no provider call", async t => {
  const fetch = t.mock.method(global, "fetch", () => { throw Error("Unexpected provider call"); });
  const previous = process.env.WHATSAPP_SEND_ENABLED;
  delete process.env.WHATSAPP_SEND_ENABLED;
  try {
    await assert.rejects(sendWhatsAppMessage({ sendNumber: testNumber, message: "test" }), { code: "disabled" });
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = previous;
  }
});

test("manual hello_world send requires a current active admin and ignores the legacy allowlist", async t => {
  const exists = t.mock.method(Admin, "exists", async () => null);
  const fetch = t.mock.method(global, "fetch", async () => Response.json({
    messages: [{ id: messageId }], contacts: [{ input: "private recipient data" }]
  }));
  const authorization = adminAuthorization();
  const body = JSON.stringify({ sendNumber: "+1 (555) 010-2031" });
  const allowlist = process.env.WHATSAPP_TEST_RECIPIENT_ALLOWLIST;
  process.env.WHATSAPP_TEMPLATE_NAME = "hello_world";
  process.env.WHATSAPP_TEMPLATE_LANGUAGE = "en_US";
  process.env.WHATSAPP_SEND_ENABLED = "true";
  try {
    assert.equal((await request("POST", sendPath, { body })).status, 401);
    assert.equal((await request("POST", sendPath, { body, authorization: "Bearer invalid" })).status, 401);
    assert.equal((await request("POST", sendPath, { body, authorization })).status, 403);
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(exists.mock.calls[0].arguments[0], { _id: adminId, role: "admin", active: true });

    exists.mock.mockImplementation(async () => ({ _id: adminId }));
    for (const legacyAllowlist of [allowlist, ""]) {
      process.env.WHATSAPP_TEST_RECIPIENT_ALLOWLIST = legacyAllowlist;
      const response = await request("POST", sendPath, { body, authorization });
      assert.equal(response.status, 200);
      assert.deepEqual(JSON.parse(response.text), { success: true, whatsappMessageId: messageId });
    }
    assert.equal(fetch.mock.callCount(), 2);
    const payload = JSON.parse(fetch.mock.calls[0].arguments[1].body);
    assert.equal(payload.to, "15550102031");
    assert.equal(payload.type, "template");
    assert.deepEqual(payload.template, { name: "hello_world", language: { code: "en_US" } });

    process.env.WHATSAPP_SEND_ENABLED = "false";
    const disabled = await request("POST", sendPath, { body, authorization });
    assert.equal(disabled.status, 503);
    assert.equal(fetch.mock.callCount(), 2);
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = "false";
    process.env.WHATSAPP_TEMPLATE_NAME = "";
    process.env.WHATSAPP_TEMPLATE_LANGUAGE = "en_GB";
    process.env.WHATSAPP_TEST_RECIPIENT_ALLOWLIST = allowlist;
  }
});

test("manual sends reject missing, malformed, or out-of-range recipient numbers", async t => {
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  const fetch = t.mock.method(global, "fetch", async () => { throw Error("Unexpected provider request"); });
  process.env.WHATSAPP_SEND_ENABLED = "true";
  process.env.WHATSAPP_TEMPLATE_NAME = "hello_world";
  try {
    for (const sendNumber of [undefined, "letters", "123456", "01234567890", "1234567890123456", 15550102031]) {
      const response = await request("POST", sendPath, {
        body: JSON.stringify({ sendNumber }),
        authorization: adminAuthorization()
      });
      assert.equal(response.status, 400);
    }
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = "false";
    process.env.WHATSAPP_TEMPLATE_NAME = "";
  }
});

test("manual sends format four configured template BODY parameters and sanitize Meta errors", async t => {
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  const fetch = t.mock.method(global, "fetch", async () => Response.json({ messages: [{ id: messageId }] }));
  const templateVariables = ["Test Patient", "Morning activity", "Drink water, then rest", "09:00 AM"];
  const authorization = adminAuthorization();
  const body = JSON.stringify({ sendNumber: testNumber, templateVariables });
  process.env.WHATSAPP_SEND_ENABLED = "true";
  process.env.WHATSAPP_TEMPLATE_NAME = "nutricare_reminder";
  try {
    const invalid = await request("POST", sendPath, {
      authorization,
      body: JSON.stringify({ sendNumber: testNumber, templateVariables: [42] })
    });
    assert.equal(invalid.status, 400);
    assert.equal(fetch.mock.callCount(), 0);

    const response = await request("POST", sendPath, { authorization, body });
    assert.equal(response.status, 200);
    const payload = JSON.parse(fetch.mock.calls[0].arguments[1].body);
    assert.deepEqual(payload.template, {
      name: "nutricare_reminder",
      language: { code: "en_GB" },
      components: [{ type: "body", parameters: templateVariables.map(text => ({ type: "text", text })) }]
    });

    fetch.mock.mockImplementation(async () => Response.json(
      { error: { message: "private Meta details" } }, { status: 400 }
    ));
    const rejected = await request("POST", sendPath, { authorization, body });
    assert.equal(rejected.status, 502);
    assert.deepEqual(JSON.parse(rejected.text), { success: false, error: "Meta rejected the WhatsApp message." });
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = "false";
    process.env.WHATSAPP_TEMPLATE_NAME = "";
  }
});

test("manual approved reminder sends four named Meta BODY values and rejects invalid mappings", async t => {
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  const fetch = t.mock.method(global, "fetch", async () => Response.json({ messages: [{ id: messageId }] }));
  const authorization = adminAuthorization();
  const namedValues = {
    scheduled_time: "09:00 AM",
    reminder_message: "Drink water, then rest",
    activity: "Morning activity",
    patient_name: "Test Patient"
  };
  const orderedValues = ["Test Patient", "Morning activity", "Drink water, then rest", "09:00 AM"];
  const send = templateVariables => request("POST", sendPath, {
    authorization, body: JSON.stringify({ sendNumber: testNumber, templateVariables })
  });
  process.env.WHATSAPP_SEND_ENABLED = "true";
  process.env.WHATSAPP_TEMPLATE_NAME = "holistic_health_reminder";
  process.env.WHATSAPP_TEMPLATE_LANGUAGE = "en_US";
  try {
    const { patient_name, ...incomplete } = namedValues;
    for (const invalid of [undefined, orderedValues.slice(1), incomplete,
      { ...incomplete, name: patient_name }, { ...namedValues, extra: "unexpected" },
      { ...namedValues, activity: " " }]) {
      assert.equal((await send(invalid)).status, 400);
    }
    assert.equal(fetch.mock.callCount(), 0);

    for (const input of [namedValues, orderedValues]) {
      assert.equal((await send(input)).status, 200);
    }
    const payloads = fetch.mock.calls.map(call => JSON.parse(call.arguments[1].body).template);
    assert.deepEqual(payloads[0], {
      name: "holistic_health_reminder",
      language: { code: "en_US" },
      components: [{
        type: "body",
        parameters: [
          { type: "text", parameter_name: "patient_name", text: "Test Patient" },
          { type: "text", parameter_name: "activity", text: "Morning activity" },
          { type: "text", parameter_name: "reminder_message", text: "Drink water, then rest" },
          { type: "text", parameter_name: "scheduled_time", text: "09:00 AM" }
        ]
      }]
    });
    assert.deepEqual(payloads[1], payloads[0]);
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = "false";
    process.env.WHATSAPP_TEMPLATE_NAME = "";
    process.env.WHATSAPP_TEMPLATE_LANGUAGE = "en_GB";
  }
});

test("sender and manual route fail closed when only free text is supplied", async t => {
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  const fetch = t.mock.method(global, "fetch", async () => { throw Error("Unexpected provider request"); });
  process.env.WHATSAPP_SEND_ENABLED = "true";
  process.env.WHATSAPP_TEMPLATE_NAME = "  ";
  try {
    await assert.rejects(sendWhatsAppMessage({ sendNumber: testNumber, message: "test" }), {
      code: "configuration",
      message: "A WhatsApp template is required."
    });
    const result = await request("POST", sendPath, {
      authorization: adminAuthorization(),
      body: JSON.stringify({ sendNumber: testNumber, message: "test" })
    });
    assert.equal(result.status, 503);
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = "false";
    process.env.WHATSAPP_TEMPLATE_NAME = "";
  }
});

test("sender honors template language precedence and emits only sanitized errors", async t => {
  process.env.WHATSAPP_SEND_ENABLED = "true";
  process.env.WHATSAPP_TEMPLATE_NAME = "sample_template";
  let upstreamStatus = 200;
  const sent = [];
  t.mock.method(global, "fetch", async (_, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    sent.push(JSON.parse(options.body));
    return Response.json({ messages: [{ id: messageId }], error: { message: "private Meta details" } }, { status: upstreamStatus });
  });
  try {
    assert.deepEqual(await sendWhatsAppMessage({ sendNumber: testNumber }), { whatsappMessageId: messageId });
    await sendWhatsAppMessage({ sendNumber: testNumber, templateLanguage: "en_US" });
    assert.deepEqual(sent.map(item => item.template.language.code), ["en_GB", "en_US"]);
    upstreamStatus = 400;
    await assert.rejects(sendWhatsAppMessage({ sendNumber: testNumber }), {
      code: "rejected", ambiguous: false, message: "Meta rejected the WhatsApp message."
    });
    upstreamStatus = 502;
    await assert.rejects(sendWhatsAppMessage({ sendNumber: testNumber }), { code: "unconfirmed", ambiguous: true });
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = "false";
    process.env.WHATSAPP_TEMPLATE_NAME = "";
  }
});

test("Meta acceptance returns the WhatsApp message ID without logging response data", async t => {
  const logger = t.mock.method(console, "warn", () => {});
  const acceptedId = "wamid.HBgMNTU1MDEwMjAzMRUCABEYEjEyMzQ1Njc4OTA=";
  t.mock.method(global, "fetch", async () => Response.json({
    messaging_product: "whatsapp",
    contacts: [{ input: testNumber, wa_id: testNumber }],
    messages: [{ id: acceptedId, message_status: "accepted" }]
  }));
  process.env.WHATSAPP_SEND_ENABLED = "true";
  try {
    assert.deepEqual(await sendWhatsAppMessage({ sendNumber: testNumber, templateName: "hello_world" }), {
      whatsappMessageId: acceptedId
    });
    assert.equal(logger.mock.callCount(), 0);
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = "false";
  }
});

test("Meta failures log diagnostic fields without leaking provider or request text", async t => {
  const logger = t.mock.method(console, "warn", () => {});
  const privateMessage = "Private meal reminder text";
  const providerText = [
    process.env.WHATSAPP_TOKEN, process.env.WHATSAPP_APP_SECRET, testNumber, privateMessage
  ].join(" ");
  const fetch = t.mock.method(global, "fetch", async () => Response.json({
    error: {
      message: providerText, code: 132012, error_subcode: 2494073, fbtrace_id: "Az8or2yhqkZfEZ-_4Qn_Bam",
      error_data: { details: providerText }
    }
  }, { status: 400 }));
  process.env.WHATSAPP_SEND_ENABLED = "true";

  const send = () => sendWhatsAppMessage({
    sendNumber: testNumber,
    templateName: "holistic_health_reminder",
    templateLanguage: "en_US",
    templateVariables: ["Test Patient", "Morning", privateMessage, "09:00 AM"]
  });
  try {
    await assert.rejects(send(), {
      code: "rejected", status: 502, ambiguous: false, message: "Meta rejected the WhatsApp message."
    });
    const [tag, log] = logger.mock.calls[0].arguments;
    assert.equal(tag, "[WhatsApp] Meta send failed");
    assert.deepEqual(JSON.parse(log), {
      reason: "http_error", httpStatus: 400, metaErrorCode: 132012,
      metaErrorMessage: "Template parameter format does not match.", metaErrorSubcode: 2494073,
      metaTraceId: "Az8or2yhqkZfEZ-_4Qn_Bam"
    });

    fetch.mock.mockImplementation(async () => Response.json({
      error: { message: providerText, code: 999999, fbtrace_id: process.env.WHATSAPP_TOKEN }
    }, { status: 502 }));
    await assert.rejects(send(), { code: "unconfirmed", status: 502, ambiguous: true });
    assert.deepEqual(JSON.parse(logger.mock.calls[1].arguments[1]), {
      reason: "http_error", httpStatus: 502, metaErrorCode: 999999,
      metaErrorMessage: "Provider error text withheld.", metaErrorSubcode: null, metaTraceId: null
    });

    for (const call of logger.mock.calls) {
      const output = call.arguments.join(" ");
      for (const sensitive of [process.env.WHATSAPP_TOKEN, process.env.WHATSAPP_APP_SECRET, testNumber, privateMessage]) {
        assert.equal(output.includes(sensitive), false);
      }
    }
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = "false";
  }
});

test("unconfirmed Meta sends distinguish missing IDs, invalid IDs, unreadable JSON, and transport failures", async t => {
  const logger = t.mock.method(console, "warn", () => {});
  const fetch = t.mock.method(global, "fetch", async () => {});
  const traceId = "Az8or2yhqkZfEZ-_4Qn_Bam";
  const cases = [
    [() => Response.json({}, { headers: { "x-fb-trace-id": traceId } }), "missing_message_id", 200, traceId],
    [() => Response.json({ messages: [{ id: testNumber }] }), "invalid_message_id", 200, null],
    [() => new Response("<html>upstream error</html>", { status: 502 }), "invalid_json_response", 502, null],
    [() => { throw Error("private transport failure"); }, "transport_error", null, null]
  ];
  process.env.WHATSAPP_SEND_ENABLED = "true";
  try {
    for (const [reply, reason, httpStatus, metaTraceId] of cases) {
      fetch.mock.mockImplementation(async () => reply());
      await assert.rejects(
        sendWhatsAppMessage({ sendNumber: testNumber, templateName: "hello_world" }),
        { code: "unconfirmed", status: 502, ambiguous: true }
      );
      assert.deepEqual(JSON.parse(logger.mock.calls.at(-1).arguments[1]), {
        reason, httpStatus, metaErrorCode: null, metaErrorMessage: null, metaErrorSubcode: null, metaTraceId
      });
    }
    assert.equal(logger.mock.callCount(), cases.length);
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = "false";
  }
});

function mockDispatchQueue(t) {
  const create = ReminderLog.create.bind(ReminderLog);
  const rows = [];
  t.mock.method(ReminderLog, "create", async occurrence => {
    const { _id } = await create(occurrence);
    const row = { ...occurrence, _id, attemptCount: 0 };
    rows.push(row);
    return row;
  });
  t.mock.method(Schedule, "exists", async () => true);
  t.mock.method(Customer, "exists", async () => true);
  t.mock.method(ReminderLog, "updateMany", async () => {});
  t.mock.method(ReminderLog, "find", () => ({
    sort: () => ({ limit: async () => rows.filter(row => row.dispatchState === "queued") })
  }));
  t.mock.method(ReminderLog, "findOneAndUpdate", async filter => {
    const row = rows.find(item => item._id === filter._id && item.dispatchState === "queued");
    if (!row) return null;
    row.dispatchState = "attempted";
    row.attemptCount += 1;
    return row;
  });
}

test("scheduler preserves plan-day text, honors opt-in, and deduplicates legacy and ambiguous attempts", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T03:30:00.000Z") });
  const schedule = {
    _id: "current",
    customerId: { _id: customerId, active: true, whatsappOptIn: true, whatsappNumber: testNumber, timezone: "Asia/Kolkata" },
    time: "09:00 AM", startDate: "2026-11-30", durationDays: 3, message: "base",
    dayMessages: [{ day: 2, message: "Second day reminder" }]
  };
  t.mock.method(Schedule, "find", () => ({
    populate: async () => [
      { ...schedule, _id: "no-consent", customerId: { ...schedule.customerId, whatsappOptIn: undefined } },
      { ...schedule, _id: "off", whatsappEnabled: false },
      { ...schedule, _id: "later", time: "10:00 AM" },
      { ...schedule, _id: "legacy" },
      { ...schedule, _id: "rejected" },
      schedule
    ]
  }));
  const insertions = new Set(["legacy"]);
  t.mock.method(ReminderLog, "create", async ({ scheduleId, dateKey }) => {
    assert.equal(dateKey, "2026-12-01");
    if (insertions.has(scheduleId)) throw Object.assign(Error("duplicate"), { code: 11000 });
    insertions.add(scheduleId);
    return { _id: reminderId };
  });
  mockDispatchQueue(t);
  const writes = t.mock.method(ReminderLog, "updateOne", async () => {});
  const statusWrites = mockReminderUpdates(t, []);
  const fetch = t.mock.method(global, "fetch", async (_, { body }) => {
    const payload = JSON.parse(body);
    assert.equal(payload.type, "template");
    assert.equal(payload.template.components[0].parameters[0].text, "Second day reminder");
    assert.equal(payload.biz_opaque_callback_data, "nutricare-reminder:" + reminderId);
    if (fetch.mock.callCount() === 1) return new Response(null, { status: 400 });
    throw Error("timeout with private details");
  });

  await processSchedules();
  assert.equal(fetch.mock.callCount(), 0);
  process.env.WHATSAPP_SEND_ENABLED = "true";
  process.env.WHATSAPP_TEMPLATE_NAME = "sample_template";
  process.env.WHATSAPP_REMINDER_TEMPLATE_MESSAGE_PARAMETER = "true";
  try {
    await processSchedules();
    await processSchedules();
    assert.deepEqual([...insertions], ["legacy", "rejected", "current"]);
    assert.equal(fetch.mock.callCount(), 2);
    assert.equal(statusWrites.mock.callCount(), 0);
    assert.equal(writes.mock.callCount(), 1);
    assert.equal(writes.mock.calls[0].arguments[1].$set.status, "failed");
    assert.equal(writes.mock.calls[0].arguments[1].$set.failureReason, "Meta rejected the WhatsApp message.");
    assert.deepEqual(ReminderLog.schema.indexes()[0][0], { scheduleId: 1, dateKey: 1 });
    assert.equal(ReminderLog.schema.indexes()[0][1].unique, true);
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = "false";
    process.env.WHATSAPP_TEMPLATE_NAME = "";
    process.env.WHATSAPP_REMINDER_TEMPLATE_MESSAGE_PARAMETER = "false";
  }
});

test("scheduler sends positional and named parameters even with no manual test recipients", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T03:30:00.000Z") });
  const schedule = {
    _id: "four-parameters",
    customerId: {
      _id: customerId, name: "Test Patient", active: true, whatsappOptIn: true,
      whatsappNumber: testNumber, timezone: "Asia/Kolkata"
    },
    activity: "Morning activity",
    time: "09:00 AM", startDate: "2026-11-30", durationDays: 3, message: "base",
    dayMessages: [{ day: 2, message: "Second day reminder" }]
  };
  t.mock.method(Schedule, "find", () => ({
    populate: async (_, fields) => {
      assert.ok(fields.split(" ").includes("name"));
      return [schedule];
    }
  }));
  t.mock.method(ReminderLog, "create", async () => ({ _id: reminderId }));
  mockDispatchQueue(t);
  const row = { _id: reminderId, whatsappAttemptedAt: new Date(), status: "pending" };
  mockReminderUpdates(t, [row]);
  const payloads = [];
  t.mock.method(global, "fetch", async (_, { body }) => {
    payloads.push(JSON.parse(body));
    return Response.json({ messages: [{ id: messageId }] });
  });

  const allowlist = process.env.WHATSAPP_TEST_RECIPIENT_ALLOWLIST;
  process.env.WHATSAPP_TEST_RECIPIENT_ALLOWLIST = "";
  process.env.WHATSAPP_SEND_ENABLED = "true";
  process.env.WHATSAPP_TEMPLATE_NAME = "sample_template";
  process.env.WHATSAPP_REMINDER_TEMPLATE_MESSAGE_PARAMETER = "4";
  try {
    await processSchedules();
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].type, "template");
    assert.equal(payloads[0].to, testNumber);
    assert.deepEqual(payloads[0].template.components, [{
      type: "body",
      parameters: [schedule.customerId.name, schedule.activity, "Second day reminder", schedule.time]
        .map(text => ({ type: "text", text }))
    }]);
    assert.equal(row.status, "sent");
    assert.equal(row.whatsappMessageId, messageId);

    process.env.WHATSAPP_REMINDER_TEMPLATE_MESSAGE_PARAMETER = "false";
    await processSchedules();
    assert.equal(payloads.length, 2);
    assert.equal(payloads[1].template.components, undefined);

    process.env.WHATSAPP_TEMPLATE_NAME = "holistic_health_reminder";
    process.env.WHATSAPP_TEMPLATE_LANGUAGE = "en_US";
    await processSchedules();
    assert.equal(payloads.length, 3);
    assert.deepEqual(payloads[2].template, {
      name: "holistic_health_reminder",
      language: { code: "en_US" },
      components: [{
        type: "body",
        parameters: [
          { type: "text", parameter_name: "patient_name", text: "Test Patient" },
          { type: "text", parameter_name: "activity", text: "Morning activity" },
          { type: "text", parameter_name: "reminder_message", text: "Second day reminder" },
          { type: "text", parameter_name: "scheduled_time", text: "09:00 AM" }
        ]
      }]
    });
    assert.equal(payloads[2].biz_opaque_callback_data, "nutricare-reminder:" + reminderId);
  } finally {
    process.env.WHATSAPP_TEMPLATE_LANGUAGE = "en_GB";
    process.env.WHATSAPP_TEST_RECIPIENT_ALLOWLIST = allowlist;
    process.env.WHATSAPP_SEND_ENABLED = "false";
    process.env.WHATSAPP_TEMPLATE_NAME = "";
    process.env.WHATSAPP_REMINDER_TEMPLATE_MESSAGE_PARAMETER = "false";
  }
});

test("automatic welcomes require both switches and active opted-in customers", async t => {
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  t.mock.method(Customer, "create", async input => new Customer(input));
  const payloads = [];
  t.mock.method(global, "fetch", async (_, { body }) => {
    payloads.push(JSON.parse(body));
    return Response.json({ messages: [{ id: messageId }] });
  });
  const create = async (fields = {}) => {
    const response = await request("POST", "/api/customers", {
      authorization: adminAuthorization(),
      body: JSON.stringify({
        name: "Test Patient", phone: testNumber, whatsappNumber: testNumber,
        active: true, whatsappOptIn: true, ...fields
      })
    });
    assert.equal(response.status, 201);
    return JSON.parse(response.text).whatsapp;
  };

  process.env.WHATSAPP_TEMPLATE_NAME = "sample_template";
  try {
    process.env.WHATSAPP_SEND_ENABLED = "true";
    delete process.env.WHATSAPP_WELCOME_ENABLED;
    assert.equal((await create()).skipped, true);

    process.env.WHATSAPP_WELCOME_ENABLED = "true";
    process.env.WHATSAPP_SEND_ENABLED = "false";
    assert.equal((await create()).skipped, true);

    process.env.WHATSAPP_SEND_ENABLED = "true";
    assert.equal((await create({ active: false })).skipped, true);
    assert.equal((await create({ whatsappOptIn: false })).skipped, true);
    assert.equal(payloads.length, 0);

    assert.deepEqual(await create(), { sent: true, skipped: false, messageId });
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].template.name, "sample_template");
    assert.equal(payloads[0].template.components, undefined);

    process.env.WHATSAPP_TEMPLATE_NAME = "";
    assert.equal((await create()).skipped, true);
    assert.equal(payloads.length, 1);
  } finally {
    process.env.WHATSAPP_SEND_ENABLED = "false";
    process.env.WHATSAPP_WELCOME_ENABLED = "false";
    process.env.WHATSAPP_TEMPLATE_NAME = "";
  }
});

test("customer creation, admin login, and reminder read remain available while writes are provider-owned", async t => {
  t.mock.method(Admin, "exists", async () => ({ _id: adminId }));
  const authorization = adminAuthorization();
  assert.equal((await request("POST", "/api/auth/register", { body: "{}" })).status, 401);
  const passwordHash = await bcrypt.hash("dummy-password", 4);
  t.mock.method(Admin, "findOne", async () => ({
    _id: adminId, role: "admin", name: "Admin", active: true, passwordHash
  }));
  const login = await request("POST", "/api/auth/login", {
    body: JSON.stringify({ email: "test@example.invalid", password: "dummy-password" })
  });
  assert.equal(login.status, 200);
  assert.equal(jwt.verify(JSON.parse(login.text).token, process.env.JWT_SECRET).adminId, adminId);

  const fetch = t.mock.method(global, "fetch", async () => { throw Error("Unexpected send"); });
  t.mock.method(Customer, "create", async input => new Customer(input));
  const customer = await request("POST", "/api/customers", {
    authorization, body: JSON.stringify({ name: "Patient", phone: testNumber, whatsappNumber: testNumber })
  });
  assert.equal(customer.status, 201);
  assert.equal(JSON.parse(customer.text).customer.whatsappOptIn, false);
  assert.equal(fetch.mock.callCount(), 0);

  t.mock.method(ReminderLog, "findById", () => ({
    select: () => ({ populate() { return this; }, then(resolve) { resolve({ status: "sent" }); } })
  }));
  assert.equal((await request("GET", "/api/reminders/" + reminderId, { authorization })).status, 200);
  assert.equal((await request("PUT", "/api/reminders/" + reminderId, {
    authorization, body: '{"status":"read"}'
  })).status, 404);
});
