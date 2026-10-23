const mongoose = require("mongoose");

const reminderLogSchema = new mongoose.Schema(
  {
    scheduleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Schedule",
      required: true,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },
    dateKey: {
      type: String,
      required: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, "dateKey must use YYYY-MM-DD"],
    },
    status: {
      type: String,
      enum: ["pending", "sent", "failed"],
      default: "pending",
      required: true,
    },
    triggeredAt: {
      type: Date,
      default: Date.now,
    },
    whatsappMessageId: {
      type: String,
      default: null,
    },
    error: {
      type: String,
      default: null,
    },
  },
  { timestamps: true }
);

reminderLogSchema.index({ scheduleId: 1, dateKey: 1 }, { unique: true });

module.exports = mongoose.model("ReminderLog", reminderLogSchema);
