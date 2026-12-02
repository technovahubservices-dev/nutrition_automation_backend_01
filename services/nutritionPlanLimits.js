const MiB = 1024 * 1024;

class NutritionPlanLimitError extends Error {}

module.exports = {
  NutritionPlanLimitError,
  MAX_UPLOAD_BYTES: 8 * MiB,
  MAX_WORKBOOK_BYTES: 32 * MiB,
  MAX_WORKBOOK_ENTRIES: 256,
  MAX_ROWS: 1000,
  MAX_COLUMNS: 128,
  MAX_PDF_PAGES: 50,
  MAX_PLAN_TEXT: 512 * 1024
};
