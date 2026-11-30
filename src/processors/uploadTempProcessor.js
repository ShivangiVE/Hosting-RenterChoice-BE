const { registerJob } = require("../jobs/registry");
const { sweepTempFiles } = require("../utils/uploadTemp");

// Hourly (server.js also runs it once at startup)
registerJob({
  name: "uploadTempSweep",
  cronExpression: "0 * * * *",
  task: sweepTempFiles,
});
