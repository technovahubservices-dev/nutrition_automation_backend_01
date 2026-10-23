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

  const rangeWithSharedPeriod = value.match(
    /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*-\s*\d{1,2}:\d{2}(?::\d{2})?\s*(AM|PM)$/
  );
  if (rangeWithSharedPeriod) {
    value = `${rangeWithSharedPeriod[1]}:${rangeWithSharedPeriod[2]}${rangeWithSharedPeriod[3] ? `:${rangeWithSharedPeriod[3]}` : ""} ${rangeWithSharedPeriod[4]}`;
  } else {
    // If a range has AM/PM only on the first time, preserve its start time.
    const startPeriodRange = value.match(
      /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)\s*-\s*\d{1,2}:\d{2}(?::\d{2})?$/
    );
    if (startPeriodRange) {
      value = `${startPeriodRange[1]}:${startPeriodRange[2]}${startPeriodRange[3] ? `:${startPeriodRange[3]}` : ""} ${startPeriodRange[4]}`;
    } else {
      // Also accept 24-hour HH:mm or HH:mm:ss, e.g. "09:00" -> 09:00.
      const twentyFourHour = value.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
      if (twentyFourHour) {
        const hour24 = Number(twentyFourHour[1]);
        const minute24 = Number(twentyFourHour[2]);
        const second24 = Number(twentyFourHour[3] ?? 0);
        if (hour24 > 23 || minute24 > 59 || second24 > 59) {
          throw new Error(`Invalid schedule time: ${original}`);
        }
        return { hour: hour24, minute: minute24, second: second24 };
      }
    }
  }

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

const getCurrentTimeInTimezone = (timezone) => {
  const now = new Date();
  const values = {};

  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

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
  parseScheduleTime,
  getCurrentTimeInTimezone,
};


