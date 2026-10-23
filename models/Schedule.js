const mongoose = require("mongoose");

const dayMessageSchema = new mongoose.Schema(
  {
    day: {
      type: Number,
      required: true,
      min: 1,
      validate: {
        validator: Number.isInteger,
        message: "day must be a whole number"
      }
    },
    message: {
      type: String,
      required: true,
      trim: true
    }
  },
  { _id: false }
);

const scheduleSchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true
    },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "NutritionPlan"
    },
    time: { type: String, required: true },
    activity: { type: String, required: true, trim: true },
    message: { type: String, required: true, trim: true },

    dayMessages: {
      type: [dayMessageSchema],
      default: undefined
    },

    repeat: {
      type: String,
      enum: ["daily", "once"],
      default: "daily"
    },
    startDate: {
      type: String,
      match: [/^\d{4}-\d{2}-\d{2}$/, "startDate must use YYYY-MM-DD"]
    },
    durationDays: {
      type: Number,
      min: [1, "durationDays must be at least 1"],
      validate: {
        validator: value =>
          value == null || (Number.isInteger(value) && value >= 1),
        message: "durationDays must be a positive whole number"
      }
    },
    whatsappEnabled: { type: Boolean, default: true },
    enabled: { type: Boolean, default: true }
  },
  { timestamps: true }
);

module.exports = mongoose.model("Schedule", scheduleSchema);
