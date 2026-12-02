class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendApiError(res, error, fallback) {
  if (error instanceof ApiError) return res.status(error.status).json({ message: error.message });
  if ([20, 263].includes(error?.code) || error?.codeName === "IllegalOperation") {
    return res.status(503).json({ message: "Database transactions are unavailable." });
  }
  console.error(fallback);
  return res.status(500).json({ message: fallback });
}

module.exports = { ApiError, sendApiError };
