module.exports = {
  types: {
    FILE_REMOVED_VIRUS_SCAN: "FILE_REMOVED_VIRUS_SCAN", // → uploader
    FILE_INFECTED_ADMIN_ALERT: "FILE_INFECTED_ADMIN_ALERT", // → Master Admins
  },

  // The uploader is notified directly, so only the admin alert needs an event
  events: {
    FILE_INFECTED_ADMIN_ALERT: { roles: ["Admin"] },
  },

  // No category on purpose: createNotification then uses its defaults
  // (in-app on, email off) and the types don't appear in the preferences UI
  categories: {},
};
