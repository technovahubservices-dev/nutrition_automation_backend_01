const cron = require("node-cron");
const Schedule = require("../models/Schedule");
const ReminderLog = require("../models/ReminderLog");
const { parseScheduleTime, getCurrentTimeInTimezone } = require("../utils/timeUtils");

let schedulerRunning = false;

const isWithinScheduleDates = (schedule, localDateKey) => {
  // Existing records without duration settings keep their legacy unlimited behavior.
  if (schedule.startDate && localDateKey < schedule.startDate) return false;
  if (schedule.startDate && Number.isInteger(schedule.durationDays) && schedule.durationDays > 0) {
    const start = new Date(`${schedule.startDate}T00:00:00.000Z`);
    start.setUTCDate(start.getUTCDate() + schedule.durationDays - 1);
    const lastDate = [
      start.getUTCFullYear(),
      String(start.getUTCMonth() + 1).padStart(2, "0"),
      String(start.getUTCDate()).padStart(2, "0")
    ].join("-");
    if (localDateKey > lastDate) return false;
  }
  return true;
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
        const timezone = customer.timezone || "Asia/Kolkata";
        const current = getCurrentTimeInTimezone(timezone);
        if (!isWithinScheduleDates(schedule, current.dateKey)) continue;
        const scheduled = parseScheduleTime(schedule.time);
        if (
          current.hour !== scheduled.hour ||
          current.minute !== scheduled.minute ||
          current.second < (scheduled.second ?? 0) ||
          current.second >= (scheduled.second ?? 0) + 10
        ) continue;

        try {
          const reminder = await ReminderLog.create({
            scheduleId: schedule._id,
            customerId: customer._id,
            dateKey: current.dateKey,
            status: "pending"
          });
          console.log(`[REMINDER DUE] ${customer.name} | ${schedule.time} | ${schedule.activity} | ${schedule.message}`);
          console.log(`Reminder ID: ${reminder._id}`);
        } catch (error) {
          if (error.code === 11000) {
            console.log(`[ALREADY PROCESSED] ${customer.name} | ${schedule.time} | ${schedule.activity}`);
            continue;
          }
          throw error;
        }
      } catch (scheduleError) {
        console.error(`Scheduler error for schedule ${schedule._id}:`, scheduleError.message);
      }
    }
  } catch (error) {
    console.error("[SCHEDULER ERROR]", error.message);
  } finally {
    schedulerRunning = false;
  }
};

const startScheduler = () => {
  console.log("Reminder scheduler started");
  cron.schedule("*/5 * * * * *", processSchedules);
};

module.exports = { startScheduler, processSchedules, isWithinScheduleDates };

