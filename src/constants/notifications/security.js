module.exports = {
  types: {
    // → every active Master Admin when a Brokerage/Team Admin runs a scoped force reset
    FORCE_RESET_RUN_STARTED: "FORCE_RESET_RUN_STARTED",
    FORCE_RESET_RUN_FINISHED: "FORCE_RESET_RUN_FINISHED",
  },

  // Sent directly to the Master Admins, so no `events` entry is needed
  events: {},

  // No category on purpose: createNotification then uses its defaults
  // (in-app on, email off) and the types don't appear in the preferences UI
  categories: {},
};
