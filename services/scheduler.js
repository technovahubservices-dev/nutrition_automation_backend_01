const cron = require("node-cron");
const Schedule = require("../models/Schedule");
const ReminderLog = require("../models/ReminderLog");
const {
  NAMED_REMINDER_TEMPLATE,
  isWhatsAppSendEnabled,
  sendWhatsAppMessage,
  WhatsAppSendError
} = require("./whatsappService");
const {
  parseScheduleTime,
  getCurrentTimeInTimezone
} = require("../utils/timeUtils");

let schedulerRunning = false;

const isWithinScheduleDates = (schedule, localDateKey) => {
  if (schedule.startDate && localDateKey < schedule.startDate) return false;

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

const processSchedules = async () => {
  if (schedulerRunning || !isWhatsAppSendEnabled()) return;
  schedulerRunning = true;
  const tickTime = new Date();

  try {
    const schedules = await Schedule.find({ enabled: true })
      .populate("customerId", "name phone whatsappNumber timezone active whatsappOptIn");

    for (const schedule of schedules) {
      try {
        const customer = schedule.customerId;
        if (!customer?.active || customer.whatsappOptIn !== true) continue;
        if (schedule.whatsappEnabled === false) continue;

        const sendNumber = customer.whatsappNumber || customer.phone;
        if (!sendNumber) continue;

        const timezone = customer.timezone || "Asia/Kolkata";
        const current = getCurrentTimeInTimezone(timezone, tickTime);

        if (!isWithinScheduleDates(schedule, current.dateKey)) continue;

        const message = getMessageForScheduleDay(schedule, current.dateKey);

        if (!message) continue;

        const scheduled = parseScheduleTime(schedule.time);
        const targetSeconds =
          scheduled.hour * 3600 +
          scheduled.minute * 60 +
          (scheduled.second || 0);

        const currentSeconds =
          current.hour * 3600 + current.minute * 60 + current.second;

        if (
          currentSeconds < targetSeconds ||
          currentSeconds >= targetSeconds + 5
        ) {
          continue;
        }

        let reminder;

        try {
          reminder = await ReminderLog.create({
            scheduleId: schedule._id,
            customerId: customer._id,
            dateKey: current.dateKey,
            status: "pending",
            whatsappAttemptedAt: new Date()
          });
        } catch (error) {
          if (error.code === 11000) continue;
          throw error;
        }


        const callbackData = "nutricare-reminder:" + reminder._id;
        let result;
        try {
          const parameterMode = process.env.WHATSAPP_REMINDER_TEMPLATE_MESSAGE_PARAMETER;
          let templateVariables;
          if (process.env.WHATSAPP_TEMPLATE_NAME?.trim() === NAMED_REMINDER_TEMPLATE || parameterMode === "4") {
            templateVariables = [customer.name, schedule.activity, message, schedule.time];
          } else if (parameterMode === "true") {
            templateVariables = [message];
          }

          result = await sendWhatsAppMessage({ sendNumber, templateVariables, callbackData });
        } catch (error) {
          const sendError = error instanceof WhatsAppSendError ? error : null;
          console.warn("[Scheduler] WhatsApp send did not complete with a confirmed message ID.", JSON.stringify({
            code: sendError?.code ?? "unexpected_error",
            ambiguous: sendError?.ambiguous ?? true
          }));
          // A pending row still holds the unique occurrence after an unconfirmed send.
          if (sendError && !sendError.ambiguous) {
            await ReminderLog.updateOne(
              { _id: reminder._id, status: "pending", whatsappMessageId: null },
              { $set: { status: "failed", failedAt: new Date(), failureReason: sendError.message } }
            );
          }
          continue;
        }

        await ReminderLog.recordProviderStatuses([{
          status: "sent",
          at: new Date(),
          whatsappMessageId: result.whatsappMessageId,
          callbackData
        }]);
      } catch {
        console.error("[Scheduler] Reminder processing failed.");
      }
    }
  } catch {
    console.error("[Scheduler] Could not load enabled schedules.");
  } finally {
    schedulerRunning = false;
  }
};

const startScheduler = () => {
  console.log("Reminder scheduler started (checks every 5 seconds)");
  cron.schedule("*/5 * * * * *", processSchedules);
};

module.exports = {
  startScheduler,
  processSchedules,
  isWithinScheduleDates,
  getPlanDay,
  getMessageForScheduleDay
};
