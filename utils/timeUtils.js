const parseScheduleTime = (timeString) => {
  const original = String(timeString ?? "").trim();
  if (!original) {
    throw new Error("Invalid schedule time: empty value");
  }

  // Accept a time range and use its start time, e.g. "7:30â€“8:15 am" -> "7:30 AM".
  // Normalize common dash characters and strip explanatory suffixes in parentheses.
  let value = original
    .replace(/[^A-Za-z0-9:()\s]+/g, "-")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();

  // Ranges use their first time, while both endpoints still have to be valid.
  const sharedPeriodRange = value.match(
    /^(\d{1,2}:\d{2}(?::\d{2})?)\s*-\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*(AM|PM)$/
  );
  const startPeriodRange = value.match(
    /^(\d{1,2}:\d{2}(?::\d{2})?)\s*(AM|PM)\s*-\s*(\d{1,2}:\d{2}(?::\d{2})?)$/
  );
  if (sharedPeriodRange || startPeriodRange) {
    const [start, end, period] = sharedPeriodRange
      ? sharedPeriodRange.slice(1)
      : [startPeriodRange[1], startPeriodRange[3], startPeriodRange[2]];
    parseScheduleTime(sharedPeriodRange ? end + " " + period : end);
    return parseScheduleTime(start + " " + period);
  }

  const twentyFourHour = value.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (twentyFourHour) {
    const [, rawHour, rawMinute, rawSecond = "0"] = twentyFourHour;
    const [hour, minute, second] = [rawHour, rawMinute, rawSecond].map(Number);
    if (hour > 23 || minute > 59 || second > 59) {
      throw new Error("Invalid schedule time.");
    }
    return { hour, minute, second };
  }

  value = value.replace(/^(\d{1,2})\s*(AM|PM)$/, "$1:00 $2");
  const match = value.match(
    /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)$/
  );

  if (!match) {
    throw new Error(
      `Invalid schedule time: ${original}. Use 08:30 PM, 11:22:30 AM, or HH:mm (24-hour) format`
    );
  }

  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? 0);
  const period = match[4];

  if (
    hour < 1 || hour > 12 ||
    minute < 0 || minute > 59 ||
    second < 0 || second > 59
  ) {
    throw new Error(`Invalid schedule time: ${original}`);
  }

  if (period === "AM" && hour === 12) hour = 0;
  if (period === "PM" && hour !== 12) hour += 12;

  return { hour, minute, second };
};

const formatters = new Map();

function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00Z");
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const getCurrentTimeInTimezone = (timezone, now = new Date()) => {
  const values = {};

  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    if (formatters.size < 512) formatters.set(timezone, formatter);
  }

  for (const part of formatter.formatToParts(now)) {
    if (part.type !== "literal") {
      values[part.type] = part.value;
    }
  }

  return {
    dateKey: `${values.year}-${values.month}-${values.day}`,
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second),
  };
};

module.exports = {
  isCalendarDate,
  parseScheduleTime,
  getCurrentTimeInTimezone,
};


