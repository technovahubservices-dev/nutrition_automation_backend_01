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
      enum: ["pending", "sent", "delivered", "read", "failed"],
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
    dueAt: Date,
    expiresAt: Date,
    nextAttemptAt: Date,
    scheduleUpdatedAt: Date,
    onceOccurrence: Boolean,
    occurrenceKey: String,
    dispatchState: { type: String, enum: ["queued", "attempted"] },
    attemptCount: Number,
    whatsappAttemptedAt: Date,
    sentAt: Date,
    deliveredAt: Date,
    readAt: Date,
    failedAt: Date,
    failureReason: String,
    error: {
      type: String,
      default: null,
    },
  },
  { timestamps: true }
);

reminderLogSchema.index({ scheduleId: 1, dateKey: 1 }, { unique: true });

reminderLogSchema.index({ scheduleId: 1, onceOccurrence: 1 }, {
  unique: true, partialFilterExpression: { onceOccurrence: true }
});
reminderLogSchema.index({ customerId: 1, dateKey: 1 });
reminderLogSchema.index({ occurrenceKey: 1 }, {
  unique: true, partialFilterExpression: { occurrenceKey: { $type: "string" } }
});
reminderLogSchema.index({ dispatchState: 1, nextAttemptAt: 1 }, {
  partialFilterExpression: { dispatchState: "queued", status: "pending" }
});
reminderLogSchema.index({ dispatchState: 1, expiresAt: 1 }, {
  partialFilterExpression: { dispatchState: "queued", status: "pending" }
});

reminderLogSchema.index({ whatsappMessageId: 1 }, {
  partialFilterExpression: { whatsappMessageId: { $type: "string" } }
});

const transitions = {
  sent: ["pending"],
  delivered: ["pending", "sent", "failed"],
  read: ["pending", "sent", "failed", "delivered"],
  failed: ["pending", "sent"]
};

reminderLogSchema.statics.recordProviderStatuses = async function (events) {
  if (!events.length) return;

  const operations = events.map(({ whatsappMessageId, status, at, callbackData, failureReason }) => {
    const idFilter = { whatsappMessageId };
    const reminderId = /^nutricare-reminder:([0-9a-f]{24})$/.exec(
      typeof callbackData === "string" ? callbackData : ""
    )?.[1];
    // Signed callbacks may arrive before the send response, or after the request timed out.
    const filter = reminderId
      ? {
          $or: [
            idFilter,
            {
              _id: new mongoose.Types.ObjectId(reminderId),
              whatsappMessageId: null,
              whatsappAttemptedAt: { $type: "date" }
            }
          ]
        }
      : idFilter;
    const canAdvance = { $in: ["$status", transitions[status]] };
    const timestampField = status + "At";
    const changes = {
      whatsappMessageId: { $literal: whatsappMessageId },
      status: { $cond: [canAdvance, status, "$status"] },
      [timestampField]: {
        $min: [{ $ifNull: ["$" + timestampField, at] }, at]
      }
    };
    if (status === "failed") {
      changes.failureReason = {
        $cond: [canAdvance, { $literal: failureReason }, "$failureReason"]
      };
    } else if (status === "delivered" || status === "read") {
      changes.failureReason = "$$REMOVE";
    }

    return { updateOne: { filter, update: [{ $set: changes }], timestamps: false } };
  });

  await this.bulkWrite(operations, { ordered: false });
};

module.exports = mongoose.model("ReminderLog", reminderLogSchema);
