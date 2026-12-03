const { registerJob } = require("../jobs/registry");
const { sweepFileScans } = require("../utils/malwareScan");

// Virus-scan sweep: checks pending files, retries unfinished follow-ups.
// Does nothing when MALWARE_SCAN_PROVIDER is "none".
registerJob({
  name: "fileScanSweep",
  cronExpression: "* * * * *",
  task: sweepFileScans,
});
