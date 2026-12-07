const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { once } = require("node:events");
const express = require("express");
const ContactEnquiry = require("../models/ContactEnquiry");

let server;
let url;
before(async () => {
  const app = express(); app.set("trust proxy", true); app.use(express.json()); app.use("/api/contact-enquiries", require("../routes/contactRoutes"));
  server = app.listen(0, "127.0.0.1"); await once(server, "listening"); url = `http://127.0.0.1:${server.address().port}/api/contact-enquiries`;
});
after(async () => { if (server) await new Promise(resolve => server.close(resolve)); });

test("contact enquiry validates and stores consultation requests", async t => {
  const create = t.mock.method(ContactEnquiry, "create", async data => data);
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fullName: "A Patient", phone: "+91 9876543210", email: "patient@example.com", consultationType: "online", preferredDate: "2030-04-15", message: "I would like to discuss a consultation." }) });
  assert.equal(response.status, 201); assert.equal(create.mock.calls[0].arguments[0].consultationType, "online");
});

test("invalid enquiry input is rejected without persistence", async t => {
  const create = t.mock.method(ContactEnquiry, "create", async data => data);
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.24" }, body: JSON.stringify({ fullName: "", phone: "bad", email: "bad", consultationType: "online", preferredDate: "not-a-date", message: "" }) });
  assert.equal(response.status, 400); assert.equal(create.mock.callCount(), 0);
});
