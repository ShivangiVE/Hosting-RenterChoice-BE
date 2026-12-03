const NotificationReminderSchedule = require("../models/NotificationReminderSchedule");
const { isStillPending } = require("../registries/reminderResolverRegistry");
const { computeNextFireAt } = require("../registries/reminderCycleRegistry");
const {
  ESCALATIONS,
  PAUSED_REMINDER_TYPES,
  getEscalationConfig,
} = require("../registries/reminderEscalationRegistry");

const { createNotification } = require("../services/notificationService");
const { registerJob } = require("../jobs/registry");

const HOUR_MS = 60 * 60 * 1000;

const EXPIRY_BATCH_SIZE = 100; // types with an escalation, per tick
const BATCH_SIZE = 20; // all other types, per tick (no email bursts)
const RETRY_DELAY_MS = 15 * 60 * 1000; // failed reminders must not block others
const LATE_MS = 24 * HOUR_MS; // backlog: later than this counts as late
const MAX_PER_USER = 5; // late ones wait when the user had this many in 24h

// Type, id and error code only — never titles, messages or user data
const logFailure = (reminder, err) =>
  console.error(
    "[ReminderProcessor] failed:",
    reminder.reminderType,
    String(reminder._id),
    err?.code || err?.name || "unknown",
  );

async function processReminders() {
  const now = new Date();

  // ── Step 1: Reactivate any paused reminders whose pausedUntil has passed ──
  await NotificationReminderSchedule.updateMany(
    { status: "paused", pausedUntil: { $lte: now } },
    { $set: { status: "active", pausedUntil: null } },
  );

  // ── Step 2: Types with an escalation first, so a backlog can't delay them ──
  const expiryTypes = Object.keys(ESCALATIONS).filter(
    (type) => !PAUSED_REMINDER_TYPES.includes(type),
  );
  const expiring = await findDue(now, { $in: expiryTypes }, EXPIRY_BATCH_SIZE);
  await Promise.all(expiring.map((r) => processSafely(r, now)));

  // ── Step 3: All other types, one after another ────────────────────────────
  const others = await findDue(
    now,
    { $nin: [...expiryTypes, ...PAUSED_REMINDER_TYPES] },
    BATCH_SIZE,
  );
  for (const reminder of others) {
    await processSafely(reminder, now, { limitPerUser: true });
  }
}

function findDue(now, reminderType, limit) {
  return NotificationReminderSchedule.find({
    status: "active",
    nextFireAt: { $lte: now },
    reminderType,
  })
    .sort({ nextFireAt: 1 })
    .limit(limit)
    .lean();
}

// Matches only while nobody else (another run, a resolve) changed the reminder
const unchanged = (reminder) => ({
  _id: reminder._id,
  status: "active",
  nextFireAt: reminder.nextFireAt,
});

// A failing reminder is logged and tried again later; it never stops the others
async function processSafely(reminder, now, opts) {
  try {
    await processOne(reminder, now, opts);
  } catch (err) {
    logFailure(reminder, err);
    await NotificationReminderSchedule.updateOne(unchanged(reminder), {
      $set: { nextFireAt: new Date(now.getTime() + RETRY_DELAY_MS) },
    }).catch(() => {});
  }
}

// Late = by the normal cycle, so a reminder that was moved on still counts
async function mustWait(reminder, now) {
  const expectedAt = computeNextFireAt(
    reminder.reminderCount,
    new Date(reminder.lastFiredAt || reminder.createdAt),
    reminder.cycleId,
  );
  if (now - expectedAt <= LATE_MS) return false;

  const recent = await NotificationReminderSchedule.countDocuments({
    userId: reminder.userId,
    lastFiredAt: { $gt: new Date(now.getTime() - 24 * HOUR_MS) },
  });
  return recent >= MAX_PER_USER;
}

async function processOne(reminder, now, { limitPerUser = false } = {}) {
  const escalation = getEscalationConfig(reminder.reminderType);
  if (escalation && escalation.isExhausted(reminder, now)) {
    await escalation.onExhausted(reminder);
    await NotificationReminderSchedule.findByIdAndUpdate(reminder._id, {
      $set: { status: "cancelled" },
    });
    return;
  }

  // ── Check: is the action still pending? ───────────────────────────────────
  const stillPending = await isStillPending(
    reminder.reminderType,
    reminder.entityId,
    reminder.userId,
  );

  if (!stillPending) {
    await NotificationReminderSchedule.updateOne(unchanged(reminder), {
      $set: { status: "resolved" },
    });
    return;
  }

  // ── Backlog: not too many late reminders for one user in a day ────────────
  if (limitPerUser && (await mustWait(reminder, now))) {
    await NotificationReminderSchedule.updateOne(unchanged(reminder), {
      $set: { nextFireAt: new Date(now.getTime() + 24 * HOUR_MS) },
    });
    return;
  }

  // ── Claim + reschedule from now (missed ones are never caught up) ─────────
  const newCount = reminder.reminderCount + 1;
  const nextFireAt = computeNextFireAt(newCount, now, reminder.cycleId);

  const claimed = await NotificationReminderSchedule.findOneAndUpdate(
    unchanged(reminder),
    { $set: { reminderCount: newCount, lastFiredAt: now, nextFireAt } },
  );
  if (!claimed) return; // another run has it, or it was resolved meanwhile

  // ── Fire the notification ─────────────────────────────────────────────────
  try {
    await createNotification({
      user: reminder.userId,
      role: reminder.role,
      type: reminder.reminderType,
      title: reminder.notificationTitle,
      message: reminder.notificationMessage,
      entityType: reminder.entityType,
      entityId: reminder.entityId,
      metadata: {
        ...reminder.metadata,
        reminderNumber: newCount,
      },
    });
  } catch (err) {
    // Not sent: undo the claim and try again later
    await NotificationReminderSchedule.updateOne(
      unchanged({ ...reminder, nextFireAt }),
      {
        $set: {
          reminderCount: reminder.reminderCount,
          lastFiredAt: reminder.lastFiredAt || null,
          nextFireAt: new Date(now.getTime() + RETRY_DELAY_MS),
        },
      },
    );
    throw err;
  }
}

module.exports = { processReminders };

registerJob({
  name: "processReminders",
  cronExpression: "* * * * *",
  task: processReminders,
});
