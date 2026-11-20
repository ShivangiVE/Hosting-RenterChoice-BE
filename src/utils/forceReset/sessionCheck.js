// Shared by authMiddleware.protect and the Socket.IO handshake — keep both in sync.
//
// passwordChangedAt is set ONLY by an admin force reset. Every token issued
// before that moment (web, mobile, impersonate) stops working. Users without
// passwordChangedAt are never affected.
const PASSWORD_RESET_REQUIRED = "PASSWORD_RESET_REQUIRED";

// Used by protect (401) and both login controllers (403)
const PASSWORD_RESET_REQUIRED_MSG =
  "For security, your password must be reset. Check your email for a reset link, or request a new one.";

const isTokenIssuedBeforePasswordReset = (decoded, user) => {
  if (!user?.passwordChangedAt) return false;
  const changedAtSec = Math.floor(
    new Date(user.passwordChangedAt).getTime() / 1000,
  );
  // jsonwebtoken always sets iat; a token without one is treated as old
  return typeof decoded?.iat !== "number" || decoded.iat < changedAtSec;
};

module.exports = {
  PASSWORD_RESET_REQUIRED,
  PASSWORD_RESET_REQUIRED_MSG,
  isTokenIssuedBeforePasswordReset,
};
