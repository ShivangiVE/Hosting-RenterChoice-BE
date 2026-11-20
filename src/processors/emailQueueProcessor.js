const EmailJob = require("../models/EmailJob");
const { getTemplate } = require("../services/email/templateRegistry");
const { decryptField } = require("../utils/fieldEncryption");
const { maskEmail, scrubSensitive } = require("../utils/maskEmail");
const { registerJob } = require("../jobs/registry");

const STALE_LOCK_MS = 10 * 60 * 1000; // a "sending" job older than this was interrupted
const MAX_BACKOFF_MINUTES = 60;
const LAST_ERROR_MAX = 300;

const positiveInt = (value, fallback) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const getConfig = () => {
  const maxPerSecond = positiveInt(process.env.EMAIL_MAX_PER_SECOND, 5);
  return {
    batchSize: positiveInt(process.env.EMAIL_BATCH_SIZE, 50),
    maxAttempts: positiveInt(process.env.EMAIL_MAX_ATTEMPTS, 5),
    sendGapMs: Math.ceil(1000 / maxPerSecond),
  };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Logs carry only: job id, template, masked address (never data / links)
const tag = (job) =>
  `job=${job._id} template=${job.template} to=${maskEmail(job.to)}`;

const safeError = (err) =>
  scrubSensitive(
    err?.cause?.message || err?.message || String(err || "Unknown error"),
  ).slice(
    0,
    LAST_ERROR_MAX,
  );

// Terminal state: data is removed so no link/code outlives the job
const finish = (job, status, lastError = "") =>
  EmailJob.updateOne(
    { _id: job._id, status: "sending", lockedAt: job.lockedAt },
    {
      $set: { status, lockedAt: null, completedAt: new Date(), lastError },
      $unset: { dataEncrypted: 1 },
    },
  );

// Jobs left in "sending" by a crash/restart → back to the queue
// (or failed, if they already used every attempt)
async function requeueStaleJobs(maxAttempts) {
  const staleBefore = new Date(Date.now() - STALE_LOCK_MS);
  const stale = { status: "sending", lockedAt: { $lte: staleBefore } };

  await EmailJob.updateMany(
    { ...stale, attempts: { $gte: maxAttempts } },
    {
      $set: {
        status: "failed",
        lockedAt: null,
        completedAt: new Date(),
        lastError: "Interrupted while sending (no attempts left)",
      },
      $unset: { dataEncrypted: 1 },
    },
  );

  const { modifiedCount } = await EmailJob.updateMany(
    { ...stale, attempts: { $lt: maxAttempts } },
    { $set: { status: "queued", lockedAt: null, nextAttemptAt: new Date() } },
  );
  if (modifiedCount) {
    console.warn(`[EmailQueue] requeued ${modifiedCount} stale job(s)`);
  }
}

// Atomic claim: two runs / two server instances can never take the same job
const claimNextJob = () =>
  EmailJob.findOneAndUpdate(
    { status: "queued", nextAttemptAt: { $lte: new Date() } },
    { $set: { status: "sending", lockedAt: new Date() }, $inc: { attempts: 1 } },
    { sort: { nextAttemptAt: 1 }, new: true },
  )
    .select("+dataEncrypted")
    .lean();

async function handleFailure(job, err, maxAttempts) {
  const lastError = safeError(err);

  if (job.attempts >= maxAttempts) {
    await finish(job, "failed", lastError);
    console.error(
      `[EmailQueue] failed ${tag(job)} attempts=${job.attempts}: ${lastError}`,
    );
    return "failed";
  }

  const delayMinutes = Math.min(2 ** job.attempts, MAX_BACKOFF_MINUTES);
  await EmailJob.updateOne(
    { _id: job._id, status: "sending", lockedAt: job.lockedAt },
    {
      $set: {
        status: "queued",
        lockedAt: null,
        nextAttemptAt: new Date(Date.now() + delayMinutes * 60 * 1000),
        lastError,
      },
    },
  );
  console.warn(
    `[EmailQueue] retry ${tag(job)} attempt=${job.attempts}/${maxAttempts} in ${delayMinutes}m: ${lastError}`,
  );
  return "retry";
}

async function sendJob(job, maxAttempts) {
  const template = getTemplate(job.template);
  if (!template) {
    // Can't succeed on retry (template removed from the registry)
    await finish(job, "failed", "Unknown template");
    console.error(`[EmailQueue] failed ${tag(job)}: unknown template`);
    return "failed";
  }

  try {
    const data = job.dataEncrypted
      ? JSON.parse(decryptField(job.dataEncrypted))
      : {};
    await template.send(job.to, data || {});
  } catch (err) {
    return handleFailure(job, err, maxAttempts);
  }

  await finish(job, "sent");
  console.log(`[EmailQueue] sent ${tag(job)}`);
  return "sent";
}

let running = false;

async function processEmailQueue() {
  // A slow run (e.g. SMTP timeouts) must not overlap the next minute's run
  if (running) return;
  running = true;

  try {
    const { batchSize, maxAttempts, sendGapMs } = getConfig();
    await requeueStaleJobs(maxAttempts);

    const summary = { sent: 0, retry: 0, failed: 0 };
    for (let i = 0; i < batchSize; i += 1) {
      const job = await claimNextJob();
      if (!job) break;

      const startedAt = Date.now();
      const outcome = await sendJob(job, maxAttempts);
      summary[outcome] += 1;

      // Rate limit: at most EMAIL_MAX_PER_SECOND sends per second
      const wait = sendGapMs - (Date.now() - startedAt);
      if (wait > 0) await sleep(wait);
    }

    if (summary.sent || summary.retry || summary.failed) {
      console.log(
        `[EmailQueue] run done: sent=${summary.sent} retry=${summary.retry} failed=${summary.failed}`,
      );
    }
  } finally {
    running = false;
  }
}

module.exports = { processEmailQueue };

registerJob({
  name: "processEmailQueue",
  cronExpression: "* * * * *",
  task: processEmailQueue,
});
