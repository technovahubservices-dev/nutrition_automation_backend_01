const cron = require("node-cron");
const Schedule = require("../models/Schedule");
const ReminderLog = require("../models/ReminderLog");
const { sendWhatsAppMessage } = require("./whatsappService");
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
  if (schedulerRunning) return;
  schedulerRunning = true;

  try {
    const schedules = await Schedule.find({ enabled: true })
      .populate("customerId", "name phone whatsappNumber timezone active");

    for (const schedule of schedules) {
      try {
        const customer = schedule.customerId;
        if (!customer || !customer.active) continue;
        if (schedule.whatsappEnabled === false) continue;

        const sendNumber = customer.whatsappNumber || customer.phone;
        if (!sendNumber) {
          console.warn(
            `[REMINDER SKIPPED] No phone number for customer ${customer._id}`
          );
          continue;
        }

        const timezone = customer.timezone || "Asia/Kolkata";
        const current = getCurrentTimeInTimezone(timezone);

        if (!isWithinScheduleDates(schedule, current.dateKey)) continue;

        const message = getMessageForScheduleDay(schedule, current.dateKey);

        if (!message) {
          console.warn(
            `[REMINDER SKIPPED] No message for plan day ` +
            `${getPlanDay(schedule.startDate, current.dateKey)} ` +
            `on schedule ${schedule._id}`
          );
          continue;
        }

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
            status: "pending"
          });
        } catch (error) {
          if (error.code === 11000) continue;
          throw error;
        }

        try {
          const result = await sendWhatsAppMessage({
            sendNumber,
            message
          });

          reminder.status = "sent";
          reminder.triggeredAt = new Date();
          reminder.whatsappMessageId = result?.messages?.[0]?.id || null;
          await reminder.save();

          console.log(
            `[REMINDER SENT] ${customer.name} | ${current.dateKey} | ` +
            `${schedule.time} | ${schedule.activity}`
          );
        } catch (sendError) {
          reminder.status = "failed";
          reminder.error = String(sendError.message || sendError).slice(0, 1000);
          await reminder.save();

          console.error(
            `[WHATSAPP SEND FAILED] Schedule ${schedule._id}:`,
            sendError.message
          );
        }
      } catch (scheduleError) {
        console.error(
          `[SCHEDULER ERROR] Schedule ${schedule._id}:`,
          scheduleError.message
        );
      }
    }
  } catch (error) {
    console.error("[SCHEDULER ERROR]", error.message);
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
