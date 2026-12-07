const { VENDOR_CHAT_STAFF_ROLES } = require("../roles");

module.exports = {
  types: {
    VENDOR_CHAT_MESSAGE: "VENDOR_CHAT_MESSAGE", // vendor wrote → RC staff in scope
    VENDOR_CHAT_REPLY: "VENDOR_CHAT_REPLY", // RC staff replied → vendor
  },

  // Sent directly to the recipients, never role-wide
  events: {},

  categories: {
    VENDOR_CHAT_MESSAGES: {
      key: "VENDOR_CHAT_MESSAGES",
      label: "Vendor Messages",
      roles: ["Admin", ...VENDOR_CHAT_STAFF_ROLES],
      types: ["VENDOR_CHAT_MESSAGE"],
    },
    VENDOR_CHAT_REPLIES: {
      key: "VENDOR_CHAT_REPLIES",
      label: "Messages from Renter's Choice",
      roles: ["Vendor"],
      types: ["VENDOR_CHAT_REPLY"],
    },
  },
};
