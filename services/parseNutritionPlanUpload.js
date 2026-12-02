const { fork } = require("node:child_process");
const { join } = require("node:path");

const PARSE_TIMEOUT_MS = 8000;
const PARSE_UNAVAILABLE = { status: 500, message: "Nutrition plan parsing is unavailable." };

async function parseNutritionPlanUpload(file, extension) {
  // Isolate native parser crashes from the API and avoid forwarding application secrets.
  const child = fork(join(__dirname, "nutritionPlanParserProcess.js"), [], {
    execArgv: ["--max-old-space-size=64", "--max-semi-space-size=8"],
    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true
  });
  const closed = new Promise(resolve => child.once("close", resolve));
  let timeout;
  try {
    return await new Promise(resolve => {
      child.once("message", resolve);
      child.on("error", () => resolve(PARSE_UNAVAILABLE));
      child.once("exit", () => resolve(PARSE_UNAVAILABLE));
      timeout = setTimeout(() => resolve({
        status: 413, message: "Nutrition plan exceeds the parsing time limit."
      }), PARSE_TIMEOUT_MS);
      child.send({ file, extension }, error => { if (error) resolve(PARSE_UNAVAILABLE); });
    });
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null && child.pid) child.kill();
    await closed;
  }
}

module.exports = parseNutritionPlanUpload;
