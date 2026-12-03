require("dotenv").config();
const http = require("http");
const app = require("./app");
const connectDB = require("./src/config/db");
const socket = require("./socket");
const { initFirebase } = require("./src/config/firebase");
const { startJobs } = require("./src/jobs/reminder.job");
const {
  startInvoiceDraftCleanupJob,
} = require("./src/jobs/invoiceDraftCleanup.job");
const { sweepTempFiles } = require("./src/utils/uploadTemp");

const PORT = process.env.PORT || 3000;

// A stray rejected promise (e.g. a fire-and-forget call without .catch) must
// not take the whole server down — log it and keep serving.
// 'uncaughtException' is deliberately NOT handled: after one the process
// state is unknown, so it should still crash and be restarted.
process.on("unhandledRejection", (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  console.error("[unhandledRejection]", err.message, "\n", err.stack);
});

const server = http.createServer(app);
// Large attachment uploads (up to 150 MB) need longer than Node's 5 min default
server.requestTimeout = 10 * 60 * 1000;

// connectDB().then(() => {
//   socket.init(server);

//   startJobs();
//   startInvoiceDraftCleanupJob();

//   server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
// });

connectDB()
  .then(() => {
    socket.init(server);

    // Push notifications (Firebase). Logs a warning and carries on without
    // push if FIREBASE_SERVICE_ACCOUNT_BASE64 isn't set — never blocks startup.
    initFirebase();

    startJobs();
    startInvoiceDraftCleanupJob();
    sweepTempFiles().catch((err) =>
      console.error("Upload temp sweep failed:", err.message),
    );

    server.listen(PORT, () => console.log(`Server running on port ${PORT}`));
  })
  .catch((err) => {
    // Startup must fail loudly so the host restarts the service
    console.error("Startup failed:", err.message);
    process.exit(1);
  });

// app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
