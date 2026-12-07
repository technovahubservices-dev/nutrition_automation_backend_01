const mongoose = require("mongoose");

const contactEnquirySchema = new mongoose.Schema({
  fullName: { type: String, required: true, trim: true, maxlength: 120 },
  phone: { type: String, required: true, trim: true, maxlength: 30 },
  email: { type: String, required: true, trim: true, lowercase: true, maxlength: 320 },
  consultationType: { type: String, required: true, enum: ["online", "in-person"] },
  preferredDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  message: { type: String, required: true, trim: true, maxlength: 3000 },
  status: { type: String, enum: ["new", "in-progress", "closed"], default: "new", index: true },
}, { timestamps: true });

contactEnquirySchema.index({ createdAt: -1 });

module.exports = mongoose.model("ContactEnquiry", contactEnquirySchema);
