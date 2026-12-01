const mongoose = require("mongoose");

const customerSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    email: { type: String, trim: true, lowercase: true },
    whatsappNumber: { type: String, required: true, trim: true },
    whatsappOptIn: { type: Boolean, default: false },
    timezone: { type: String, default: "Asia/Kolkata" },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Customer", customerSchema);
