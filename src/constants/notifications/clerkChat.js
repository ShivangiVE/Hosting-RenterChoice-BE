module.exports = {
  types: {
    CLERK_CHAT_FROM_CLERK: "CLERK_CHAT_FROM_CLERK", // clerk wrote → owner
    CLERK_CHAT_FROM_OWNER: "CLERK_CHAT_FROM_OWNER", // owner wrote → clerk
  },

  // Sent directly to the other side of the chat, never role-wide
  events: {},

  // emailDisabled: in-app + push only, whatever is saved (no email, no digest)
  categories: {
    CLERK_CHAT_OWNER_MESSAGES: {
      key: "CLERK_CHAT_OWNER_MESSAGES",
      label: "Messages from Owners",
      roles: ["InspectionClerk"],
      types: ["CLERK_CHAT_FROM_OWNER"],
      emailDisabled: true,
    },
    CLERK_CHAT_CLERK_MESSAGES: {
      key: "CLERK_CHAT_CLERK_MESSAGES",
      label: "Messages from Inspection Clerks",
      roles: ["Owner"],
      types: ["CLERK_CHAT_FROM_CLERK"],
      emailDisabled: true,
    },
  },
};
