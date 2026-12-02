const XLSX = require("xlsx");
const { NutritionPlanLimitError, MAX_ROWS, MAX_COLUMNS, MAX_PLAN_TEXT } = require("./nutritionPlanLimits");

const normalizeHeader = (value) =>
  String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");

const getCell = (row, names) => {
  for (const name of names) {
    const key = Object.keys(row).find(
      (header) => normalizeHeader(header) === normalizeHeader(name)
    );
    if (key !== undefined && String(row[key] ?? "").trim()) {
      return String(row[key]).trim();
    }
  }
  return "";
};

const normalizeRow = (row, index) => {
  const time = getCell(row, ["Time"]);
  const activity = getCell(row, ["Activity", "Meal"]);
  const message = getCell(row, ["Message"]) || activity;

  if (!time || !activity) {
    throw new Error(
      `Invalid row ${index + 2}: Time and Activity (or Meal) are required`
    );
  }

  return { time, activity, message };
};

const getDayNumbers = (header) => {
  const text = String(header ?? "").trim();
  const range = text.match(/^day\s*(\d+)\s*[-–—]\s*(\d+)/i);

  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (end < start || end - start > 30) return [];
    return Array.from(
      { length: end - start + 1 },
      (_, index) => start + index
    );
  }

  const single = text.match(/^day\s*(\d+)(?:\s|$)/i);
  return single ? [Number(single[1])] : [];
};

function parseNutritionSpreadsheet(input, { csv = false } = {}) {
  const options = { sheets: 0, sheetRows: MAX_ROWS + 1, dense: true };
  const workbook = csv
    ? XLSX.read(input, { ...options, type: "string" })
    : Buffer.isBuffer(input) ? XLSX.read(input, options) : XLSX.readFile(input, options);
  const sheetName = workbook.SheetNames[0];

  if (!sheetName) {
    throw new Error("Spreadsheet does not contain any sheet");
  }

  const sheet = workbook.Sheets[sheetName];
  if (!sheet?.["!ref"]) throw new Error("Spreadsheet is empty");
  const range = XLSX.utils.decode_range(sheet["!fullref"] || sheet["!ref"]);
  if (range.e.r >= MAX_ROWS || range.e.c >= MAX_COLUMNS) throw new NutritionPlanLimitError();

  const matrix = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    defval: "",
    raw: false
  });

  if (!matrix.length) throw new Error("Spreadsheet is empty");
  let textLength = 0;
  for (const row of matrix) {
    for (const cell of row) {
      textLength += String(cell ?? "").length;
      if (textLength > MAX_PLAN_TEXT) throw new NutritionPlanLimitError();
    }
  }

  const headerIndex = matrix.findIndex((row) => {
    const headers = row.map(normalizeHeader);
    return headers.includes("time") &&
      (headers.includes("activity") || headers.includes("meal"));
  });

  if (headerIndex === -1) {
    throw new Error(
      "Could not find headers. Expected Time and Activity or Meal columns."
    );
  }

  const headers = matrix[headerIndex].map((header) =>
    String(header ?? "").trim()
  );

  const rows = matrix.slice(headerIndex + 1)
    .filter((row) => row.some((cell) => String(cell ?? "").trim() !== ""))
    .map((row) => {
      const result = Object.create(null);
      headers.forEach((header, columnIndex) => {
        if (header) result[header] = row[columnIndex] ?? "";
      });
      return result;
    });

  if (!rows.length) {
    throw new Error("No nutrition plan data found below the header row");
  }

  const dayColumns = headers
    .map((header) => ({ header, days: getDayNumbers(header) }))
    .filter((column) => column.days.length > 0);

  if (!dayColumns.length) return rows.map(normalizeRow);

  const grouped = new Map();
  let expandedTextLength = 0;

  rows.forEach((row, index) => {
    const time = getCell(row, ["Time"]);
    const activity = getCell(row, ["Activity", "Meal"]);

    if (!time || !activity) {
      throw new Error(
        `Invalid meal-plan row ${headerIndex + index + 2}: Time and Meal are required`
      );
    }

    const key = `${time.trim().toLowerCase()}|${activity.trim().toLowerCase()}`;

    if (!grouped.has(key)) {
      grouped.set(key, {
        time,
        activity,
        message: activity,
        dayMessages: []
      });
    }

    const schedule = grouped.get(key);

    dayColumns.forEach(({ header, days }) => {
      const mealDescription = String(row[header] ?? "").trim();
      if (!mealDescription) return;

      days.forEach((day) => {
        const message = `Day ${day}: ${mealDescription}`;
        expandedTextLength += message.length + 1;
        if (expandedTextLength > MAX_PLAN_TEXT) throw new NutritionPlanLimitError();
        const existing = schedule.dayMessages.find(
          (item) => item.day === day
        );

        if (existing) {
          existing.message += `\n${message}`;
        } else {
          schedule.dayMessages.push({ day, message });
        }
      });
    });
  });

  const schedules = Array.from(grouped.values()).map((schedule) => ({
    ...schedule,
    dayMessages: schedule.dayMessages.sort((a, b) => a.day - b.day)
  }));

  if (!schedules.length) {
    throw new Error("No meals found in the day columns");
  }

  return schedules;
}

const parseNutritionExcel = parseNutritionSpreadsheet;

module.exports = {
  parseNutritionExcel,
  parseNutritionSpreadsheet
};
