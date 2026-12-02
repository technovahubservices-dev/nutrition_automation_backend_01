const cors = require("cors");

function configuredOrigins(env = process.env) {
  const origins = new Set(["https://www.holistichealthnook.in"]);
  for (const item of (env.CORS_ALLOWED_ORIGINS || "").split(",")) {
    if (!item.trim()) continue;
    try {
      const url = new URL(item.trim());
      if (["https:", "http:"].includes(url.protocol) && url.pathname === "/"
          && !url.search && !url.hash && !url.username && !url.password) origins.add(url.origin);
    } catch {
      // Malformed entries, including wildcards, grant no access.
    }
  }
  if (env.NODE_ENV !== "production") {
    for (const port of [3000, 4173, 5173, 5174]) {
      origins.add("http://localhost:" + port);
      origins.add("http://127.0.0.1:" + port);
    }
  }
  return origins;
}

function browserCors(env) {
  const origins = configuredOrigins(env);
  const applyCors = cors({ origin: (origin, callback) => callback(null, origins.has(origin)) });
  return (req, res, next) => {
    const origin = req.get("Origin");
    if (!origin) return next();
    if (!origins.has(origin)) return res.status(403).json({ message: "Origin is not allowed." });
    return applyCors(req, res, next);
  };
}

module.exports = browserCors;
