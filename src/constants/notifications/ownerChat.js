const { OWNER_REQUEST_REVIEWER_ROLES } = require("../roles");

module.exports = {
  types: {
    OWNER_CHAT_MESSAGE: "OWNER_CHAT_MESSAGE", // owner wrote → the portfolio's team
    OWNER_CHAT_REPLY: "OWNER_CHAT_REPLY", // staff replied → owner
  },

  // Sent directly to the recipients, never role-wide
  events: {},

  categories: {
    OWNER_CHAT_MESSAGES: {
      key: "OWNER_CHAT_MESSAGES",
      label: "Owner Messages",
      roles: ["Admin", ...OWNER_REQUEST_REVIEWER_ROLES],
      types: ["OWNER_CHAT_MESSAGE"],
    },
    OWNER_CHAT_REPLIES: {
      key: "OWNER_CHAT_REPLIES",
      label: "Messages from Renter's Choice",
      roles: ["Owner"],
      types: ["OWNER_CHAT_REPLY"],
    },
  },
};
