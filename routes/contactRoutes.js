const express = require("express");
const ContactEnquiry = require("../models/ContactEnquiry");

const router = express.Router();
const recentRequests = new Map();
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^[+\d()\-\s]{7,30}$/;

function clean(value, maxLength) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, maxLength);
}

router.post("/", async (req, res) => {
  const now = Date.now();
  const requestKey = req.ip || "unknown";
  const previous = recentRequests.get(requestKey) || 0;
  if (now - previous < 30_000) return res.status(429).json({ message: "Please wait before sending another enquiry." });

  const fullName = clean(req.body?.fullName, 120);
  const phone = clean(req.body?.phone, 30);
  const email = clean(req.body?.email, 320).toLowerCase();
  const consultationType = clean(req.body?.consultationType, 20);
  const preferredDate = clean(req.body?.preferredDate, 10);
  const message = clean(req.body?.message, 3000);
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(preferredDate) && !Number.isNaN(Date.parse(`${preferredDate}T00:00:00Z`));
  if (!fullName || !PHONE_PATTERN.test(phone) || !EMAIL_PATTERN.test(email) || !["online", "in-person"].includes(consultationType) || !validDate || !message) {
    return res.status(400).json({ message: "Please complete all consultation enquiry fields correctly." });
  }
  recentRequests.set(requestKey, now);

  try {
    await ContactEnquiry.create({ fullName, phone, email, consultationType, preferredDate, message });
    return res.status(201).json({ message: "Your consultation enquiry has been received." });
  } catch {
    return res.status(503).json({ message: "We could not save your enquiry. Please try again." });
  }
});

module.exports = router;
