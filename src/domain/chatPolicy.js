const { VENDOR_CHAT_STAFF_ROLES } = require("../constants/roles");

// RC side of a vendor chat on a closed WO: the staff roles + Admin
const isVendorChatStaff = (role) =>
  role === "Admin" || VENDOR_CHAT_STAFF_ROLES.includes(role);

/**
 * Chat policy based on:
 * - Work order status
 * - Participants roles
 */
const canSendMessage = ({ senderRole, receiverRoles, workOrderStatus }) => {
  // No work order → always allow
  if (!workOrderStatus) return true;

  // Work order is OPEN → allow all valid chats
  if (workOrderStatus === "open") return true;

  // Work order is CLOSED
  if (workOrderStatus === "closed") {
    // 🚨 Tenant chat blocked
    if (receiverRoles.includes("Tenant")) return false;

    //  RC chat allowed
    if (receiverRoles.includes("RepairsTeam")) return true;

    // Vendor ↔ RC (Internal Team / Office Admin / Admin) stays open; tenant chats
    // keep the rules above
    if (
      (senderRole === "Vendor" && receiverRoles.some(isVendorChatStaff)) ||
      (isVendorChatStaff(senderRole) && receiverRoles.includes("Vendor"))
    ) {
      return true;
    }
  }

  return false;
};

module.exports = { canSendMessage };
