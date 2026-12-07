const { createHash } = require("node:crypto");
const cron = require("node-cron");
const Schedule = require("../models/Schedule");
const Customer = require("../models/Customer");
const NutritionPlan = require("../models/NutritionPlan");
const ReminderLog = require("../models/ReminderLog");
const {
  NAMED_REMINDER_TEMPLATE,
  isWhatsAppSendEnabled,
  sendWhatsAppMessage,
  WhatsAppSendError
} = require("./whatsappService");
const { isCalendarDate, parseScheduleTime } = require("../utils/timeUtils");
const { findDueTime, catchUpWindowMs } = require("./reminderTiming");
const { processPendingPatientDeletions } = require("./patientDeletionCleanup");

let schedulerRunning = false;

const isWithinScheduleDates = (schedule, localDateKey) => {
  if (schedule.startDate && (!isCalendarDate(schedule.startDate) || localDateKey < schedule.startDate)) return false;
  if (schedule.durationDays != null && (!Number.isSafeInteger(schedule.durationDays) || schedule.durationDays < 1)) return false;

  if (
    schedule.startDate &&
    Number.isInteger(schedule.durationDays) &&
    schedule.durationDays > 0
  ) {
    const start = new Date(`${schedule.startDate}T00:00:00.000Z`);
    start.setUTCDate(start.getUTCDate() + schedule.durationDays - 1);

    const lastDate = [
      start.getUTCFullYear(),
      String(start.getUTCMonth() + 1).padStart(2, "0"),
      String(start.getUTCDate()).padStart(2, "0")
    ].join("-");

    if (localDateKey > lastDate) return false;
  }

  if (
    Number.isInteger(schedule.durationDays) &&
    schedule.durationDays > 0 &&
    !schedule.startDate
  ) {
    return false;
  }

  return true;
};

const getPlanDay = (startDate, localDateKey) => {
  if (!startDate || !localDateKey) return null;

  const start = new Date(`${startDate}T00:00:00.000Z`);
  const current = new Date(`${localDateKey}T00:00:00.000Z`);

  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(current.getTime()) ||
    current < start
  ) {
    return null;
  }

  return Math.floor((current.getTime() - start.getTime()) / 86400000) + 1;
};

const getMessageForScheduleDay = (schedule, localDateKey) => {
  if (!Array.isArray(schedule.dayMessages) || schedule.dayMessages.length === 0) {
    return schedule.message;
  }

  const day = getPlanDay(schedule.startDate, localDateKey);
  if (!day) return null;

  const dayEntry = schedule.dayMessages.find(item => item.day === day);
  return dayEntry?.message || null;
};

const eligibleCustomer = customer => customer?.active && customer.whatsappOptIn === true;

function eligibleDate(schedule, dateKey) {
  if (schedule.repeat === "once") return schedule.startDate === dateKey;
  if (schedule.repeat != null && schedule.repeat !== "daily") return false;
  return isWithinScheduleDates(schedule, dateKey);
}

async function hasLegacyPlanOccurrence(schedule, dateKey, localSecond) {
  const activity = String(schedule.activity || "").trim().toLowerCase();
  const legacy = await ReminderLog.find({
    customerId: schedule.customerId._id, dateKey, occurrenceKey: { $exists: false },
    scheduleId: { $ne: schedule._id }
  }).select("scheduleId").populate("scheduleId", "planId activity time");
  return legacy.some(({ scheduleId: previous }) => {
    if (!previous?.planId || previous.activity?.trim().toLowerCase() !== activity) return false;
    try {
      const { hour, minute, second } = parseScheduleTime(previous.time);
      return ((hour * 60 + minute) * 60 + second) * 1000 === localSecond;
    } catch {
      return false;
    }
  });
}

async function enqueueOccurrence(schedule, now, windowMs) {
  const customer = schedule.customerId;
  if (schedule.whatsappEnabled === false || !eligibleCustomer(customer)) return;

  const occurrence = findDueTime(schedule.time, customer.timezone || "Asia/Kolkata", now, windowMs,
    dateKey => eligibleDate(schedule, dateKey));
  if (!occurrence || !getMessageForScheduleDay(schedule, occurrence.dateKey)) return;

  // A newly edited schedule or consent record cannot backdate an occurrence outside the live window.
  const changedAt = Math.max(+schedule.updatedAt || 0, +customer.updatedAt || 0);
  if (changedAt > +occurrence.dueAt + 5_000) return;

  const { localSecond, ...timing } = occurrence;
  // A replacement nutrition plan has new schedule IDs but retains an occurrence's patient, local slot and activity.
  const occurrenceKey = schedule.planId && createHash("sha256").update(JSON.stringify([
    String(customer._id), timing.dateKey, localSecond, String(schedule.activity || "").trim().toLowerCase()
  ])).digest("hex");
  if (occurrenceKey && await hasLegacyPlanOccurrence(schedule, timing.dateKey, localSecond)) return;
  const onceOccurrence = schedule.repeat === "once";
  if (onceOccurrence && await ReminderLog.exists({ scheduleId: schedule._id, dateKey: { $ne: occurrence.dateKey } })) return;
  try {
    await ReminderLog.create({
      scheduleId: schedule._id,
      customerId: customer._id,
      ...timing,
      ...(occurrenceKey && { occurrenceKey }),
      scheduleUpdatedAt: schedule.updatedAt,
      ...(onceOccurrence && { onceOccurrence }),
      status: "pending",
      dispatchState: "queued",
      nextAttemptAt: occurrence.dueAt
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
}

async function dispatchOccurrence(occurrence, schedule) {
  const customer = schedule?.customerId;
  if (!eligibleCustomer(customer)
      || schedule.whatsappEnabled === false
      || String(customer._id) !== String(occurrence.customerId)
      || +(schedule.updatedAt || 0) !== +(occurrence.scheduleUpdatedAt || 0)
      || !eligibleDate(schedule, occurrence.dateKey)) return;

  const sendNumber = customer.whatsappNumber || customer.phone;
  const message = getMessageForScheduleDay(schedule, occurrence.dateKey);
  if (!sendNumber || !message) return;

  // Recheck the snapshot before claiming: a plan can be deleted or consent can change between scan and send.
  if (!await Schedule.exists({ _id: schedule._id, enabled: true, updatedAt: schedule.updatedAt ?? null })) return;
  if (!await Customer.exists({
    _id: customer._id, active: true, whatsappOptIn: true, updatedAt: customer.updatedAt ?? null
  })) return;
  if (schedule.planId && !await NutritionPlan.exists({ _id: schedule.planId, customerId: customer._id })) return;
  if (!isWhatsAppSendEnabled()) return;

  const now = new Date();
  const claimed = await ReminderLog.findOneAndUpdate(
    { _id: occurrence._id, status: "pending", dispatchState: "queued",
      nextAttemptAt: { $lte: now }, expiresAt: { $gt: now }, whatsappMessageId: null },
    { $set: { dispatchState: "attempted", whatsappAttemptedAt: now }, $inc: { attemptCount: 1 } },
    { new: true }
  );
  if (!claimed) return;

  const callbackData = "nutricare-reminder:" + occurrence._id;
  const parameterMode = process.env.WHATSAPP_REMINDER_TEMPLATE_MESSAGE_PARAMETER;
  let templateVariables;
  if (process.env.WHATSAPP_TEMPLATE_NAME?.trim() === NAMED_REMINDER_TEMPLATE || parameterMode === "4") {
    templateVariables = [customer.name, schedule.activity, message, schedule.time];
  } else if (parameterMode === "true") {
    templateVariables = [message];
  }

  let result;
  try {
    result = await sendWhatsAppMessage({ sendNumber, templateVariables, callbackData });
  } catch (error) {
    const typed = error instanceof WhatsAppSendError;
    console.warn("[Scheduler] WhatsApp send unconfirmed or rejected.", JSON.stringify({
      code: typed ? error.code : "unexpected_error", ambiguous: typed ? error.ambiguous : true
    }));
    // The claim stays attempted on an uncertain outcome or a crash. Only a signed callback can settle it.
    if (!typed || error.ambiguous) return;

    const failedAt = new Date();
    const retryAt = new Date(failedAt.getTime() + (error.retryAfterMs ?? 60_000));
    const retry = error.retryable === true && claimed.attemptCount === 1 && retryAt < occurrence.expiresAt;
    const filter = { _id: occurrence._id, status: "pending", dispatchState: "attempted",
      whatsappMessageId: null, attemptCount: claimed.attemptCount };
    if (retry) {
      await ReminderLog.updateOne(filter, {
        $set: { dispatchState: "queued", nextAttemptAt: retryAt },
        $unset: { whatsappAttemptedAt: "" }
      });
    } else {
      await ReminderLog.updateOne(filter, { $set: { status: "failed", failedAt, failureReason: error.message } });
    }
    return;
  }

  await ReminderLog.recordProviderStatuses([{
    status: "sent", at: new Date(), whatsappMessageId: result.whatsappMessageId, callbackData
  }]);
}

const processSchedules = async () => {
  if (schedulerRunning || !isWhatsAppSendEnabled()) return;
  schedulerRunning = true;
  const tickTime = new Date();

  try {
    const schedules = await Schedule.find({ enabled: true })
      .populate("customerId", "name phone whatsappNumber timezone active whatsappOptIn updatedAt");
    const activeSchedules = new Map(schedules.map(schedule => [String(schedule._id), schedule]));
    const windowMs = catchUpWindowMs(process.env.WHATSAPP_REMINDER_CATCH_UP_MINUTES);

    // Persist due work before any network call can delay the next schedule.
    for (const schedule of schedules) {
      try {
        await enqueueOccurrence(schedule, tickTime, windowMs);
      } catch {
        console.error("[Scheduler] Could not enqueue a reminder.");
      }
    }

    await ReminderLog.updateMany(
      { status: "pending", dispatchState: "queued", expiresAt: { $lte: tickTime } },
      { $set: { status: "failed", failedAt: tickTime, failureReason: "Reminder expired before sending." } }
    );
    const queue = await ReminderLog.find({
      status: "pending", dispatchState: "queued", nextAttemptAt: { $lte: tickTime }, expiresAt: { $gt: tickTime }
    }).sort({ nextAttemptAt: 1 }).limit(100);
    const dispatchStartedAt = Date.now();
    for (const occurrence of queue) {
      if (Date.now() - dispatchStartedAt >= 5_000) break;
      try {
        await dispatchOccurrence(occurrence, activeSchedules.get(String(occurrence.scheduleId)));
      } catch {
        console.error("[Scheduler] Reminder processing failed.");
      }
    }
  } catch {
    console.error("[Scheduler] Could not load reminder work.");
  } finally {
    schedulerRunning = false;
  }
};

const startScheduler = () => {
  console.log("Reminder scheduler started (checks every 5 seconds)");
  cron.schedule("*/5 * * * * *", processSchedules);
  cron.schedule("*/30 * * * * *", processPendingPatientDeletions);
};

module.exports = {
  startScheduler,
  processSchedules,
  isWithinScheduleDates,
  getPlanDay,
  getMessageForScheduleDay
};
