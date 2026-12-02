const { getCurrentTimeInTimezone, parseScheduleTime, isCalendarDate } = require("../utils/timeUtils");

const MAX_CATCH_UP_MINUTES = 10;
const LIVE_WINDOW_MS = 5_000;
const MAX_OCCURRENCE_AGE_MS = MAX_CATCH_UP_MINUTES * 60_000;

function catchUpWindowMs(value) {
  const minutes = Number(value ?? 0);
  return Number.isInteger(minutes) && minutes > 0 && minutes <= MAX_CATCH_UP_MINUTES
    ? minutes * 60_000 : LIVE_WINDOW_MS;
}

function wallTime(parts) {
  return Date.parse(parts.dateKey) + ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000;
}

function findDueTime(scheduleTime, timezone, now, windowMs, isEligibleDate) {
  const clock = parseScheduleTime(scheduleTime);
  const to = now.getTime();
  const from = to - windowMs;
  const instants = [from, to].map(value => Math.floor(value / 1000) * 1000);
  const localTimes = instants.map(value => getCurrentTimeInTimezone(timezone, new Date(value)));
  const dates = new Set(localTimes.map(part => part.dateKey));
  const offsets = new Set(localTimes.map((part, i) => wallTime(part) - instants[i]));
  const candidates = [];
  for (const dateKey of dates) {
    if (!isCalendarDate(dateKey) || !isEligibleDate(dateKey)) continue;
    const target = wallTime({ ...clock, dateKey });
    for (const offset of offsets) {
      const dueAt = target - offset;
      if (dueAt <= from || dueAt > to) continue;
      const local = getCurrentTimeInTimezone(timezone, new Date(dueAt));
      if (local.dateKey === dateKey && wallTime(local) === target) {
        candidates.push({ dateKey, localSecond: target - Date.parse(dateKey),
          dueAt: new Date(dueAt), expiresAt: new Date(dueAt + MAX_OCCURRENCE_AGE_MS) });
      }
    }
  }
  return candidates.sort((a, b) => a.dueAt - b.dueAt)[0];
}

module.exports = { findDueTime, catchUpWindowMs };
