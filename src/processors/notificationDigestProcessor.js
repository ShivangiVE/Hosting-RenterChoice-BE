const NotificationDigestQueueItem = require("../models/NotificationDigestQueueItem");
const User = require("../models/User");
const { sendDigestEmail } = require("../services/notificationEmailService");
const {
  getCategoryPreference,
} = require("../services/notificationPreferenceService");
const { registerJob } = require("../jobs/registry");

const TIERS = [
  { frequency: "daily", cron: "0 7 * * *", label: "Daily" },
  { frequency: "every3days", cron: "0 7 */3 * *", label: "Every 3 Days" },
  { frequency: "weekly", cron: "0 7 * * 1", label: "Weekly" },
];

// Items whose category still has email on (it may be off since they were queued)
const withEmailOn = async (userId, items) => {
  const emailOn = {};
  for (const key of new Set(items.map((i) => i.categoryKey))) {
    emailOn[key] = (await getCategoryPreference(userId, key)).emailEnabled;
  }
  return items.filter((i) => emailOn[i.categoryKey]);
};

const runTier = async (frequency, label) => {
  const items = await NotificationDigestQueueItem.find({
    frequency,
    sentInDigestAt: null,
  });
  const byUser = items.reduce((acc, item) => {
    (acc[item.user] = acc[item.user] || []).push(item);
    return acc;
  }, {});

  for (const [userId, userItems] of Object.entries(byUser)) {
    try {
      const user = await User.findById(userId);
      // Deactivated: no email, the items below are dropped
      if (user && user.isActive !== false) {
        const toSend = await withEmailOn(userId, userItems);
        if (toSend.length) await sendDigestEmail(user, toSend, label);
      }
      await NotificationDigestQueueItem.updateMany(
        { _id: { $in: userItems.map((i) => i._id) } },
        { sentInDigestAt: new Date() },
      );
    } catch (err) {
      console.error(`[Digest] failed for user ${userId}:`, err.message);
    }
  }
};

TIERS.forEach(({ frequency, cron, label }) => {
  registerJob({
    name: `notificationDigest:${frequency}`,
    cronExpression: cron,
    task: () => runTier(frequency, label),
  });
});
