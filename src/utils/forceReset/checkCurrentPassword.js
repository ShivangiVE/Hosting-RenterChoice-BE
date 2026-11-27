const User = require("../../models/User");
const { sendError } = require("../response");

// Re-auth for a sensitive action. Returns an error response or null.
// 403 (not 401): the FE treats 401 as an expired session.
async function checkCurrentPassword(req, res, currentPassword) {
  if (!currentPassword) {
    return sendError(res, "Your password is required to perform this action", 400);
  }
  const actor = await User.findById(req.user._id).select("+password");
  if (!actor || !(await actor.matchPassword(String(currentPassword)))) {
    return sendError(res, "Incorrect password. Action not permitted.", 403, {
      code: "INVALID_CURRENT_PASSWORD",
    });
  }
  return null;
}

module.exports = { checkCurrentPassword };
