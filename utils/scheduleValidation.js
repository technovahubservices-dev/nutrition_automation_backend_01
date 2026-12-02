const { isObjectIdOrHexString } = require("mongoose");
const Customer = require("../models/Customer");
const NutritionPlan = require("../models/NutritionPlan");
const { parseScheduleTime, isCalendarDate } = require("./timeUtils");
const { ApiError } = require("./apiErrors");

function validateTiming({ time, startDate, durationDays, repeat = "daily" }, { allowUndated = false } = {}) {
  try {
    parseScheduleTime(time);
  } catch {
    throw new ApiError(400, "Invalid schedule time. Use HH:mm, an AM/PM time, or a supported time range.");
  }
  if (repeat !== "daily" && repeat !== "once") throw new ApiError(400, "Repeat must be daily or once.");
  if (allowUndated && repeat === "daily" && startDate == null && durationDays == null) return;
  if (!isCalendarDate(startDate)) throw new ApiError(400, "Start date must be a valid YYYY-MM-DD calendar date.");
  if (!Number.isSafeInteger(durationDays) || durationDays < 1
      || !Number.isFinite(Date.parse(startDate) + (durationDays - 1) * 86_400_000)
      || Date.parse(startDate) + (durationDays - 1) * 86_400_000 > Date.UTC(9999, 11, 31)) {
    throw new ApiError(400, "Duration must be a positive whole number within the calendar range.");
  }
}

function cleanSchedule(item, context) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new ApiError(400, "Invalid schedule data.");
  }
  const { time, activity, message, startDate } = item;
  if (typeof time !== "string" || typeof activity !== "string" || !activity.trim()
      || (message != null && typeof message !== "string")
      || (startDate != null && typeof startDate !== "string")) {
    throw new ApiError(400, "Time, activity, message and start date must be valid text fields.");
  }

  const fields = {
    time: time.trim(),
    activity: activity.trim(),
    message: (message || activity).trim(),
    startDate: startDate?.trim(),
    durationDays: item.durationDays == null || item.durationDays === "" ? undefined : Number(item.durationDays),
    repeat: item.repeat === undefined ? "daily" : item.repeat
  };
  if (item.durationDays != null && !["number", "string"].includes(typeof item.durationDays)) {
    throw new ApiError(400, "Duration must be a positive whole number.");
  }
  if (!fields.message) throw new ApiError(400, "A schedule message is required.");
  validateTiming(fields, context);

  for (const flag of ["enabled", "whatsappEnabled"]) {
    if (item[flag] === undefined) continue;
    if (typeof item[flag] !== "boolean") throw new ApiError(400, "Schedule flags must be boolean.");
    fields[flag] = item[flag];
  }
  return fields;
}

function cleanDayMessages(entries, durationDays) {
  if (entries === undefined) return undefined;
  if (!Array.isArray(entries)) throw new ApiError(400, "Day-specific messages must be an array.");
  const seen = new Set();
  return entries.map(entry => {
    const day = Number(entry?.day);
    if (!Number.isSafeInteger(day) || day < 1 || day > durationDays
        || seen.has(day) || typeof entry?.message !== "string" || !entry.message.trim()) {
      throw new ApiError(400, "Day-specific messages need unique positive day numbers within the duration and non-empty text.");
    }
    seen.add(day);
    return { day, message: entry.message.trim() };
  }).sort((a, b) => a.day - b.day);
}

async function validateScheduleReferences(customerId, planId) {
  if (!isObjectIdOrHexString(customerId)) throw new ApiError(400, "Invalid customer ID.");
  if (planId != null && !isObjectIdOrHexString(planId)) throw new ApiError(400, "Invalid nutrition plan ID.");
  if (!await Customer.exists({ _id: customerId })) throw new ApiError(404, "Customer not found.");
  if (planId != null && !await NutritionPlan.exists({ _id: planId, customerId })) {
    throw new ApiError(400, "Nutrition plan does not belong to this customer or is unavailable.");
  }
}

module.exports = { cleanSchedule, cleanDayMessages, validateScheduleReferences };
