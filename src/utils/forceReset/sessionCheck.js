// passwordChangedAt is set by an admin force reset, and by any password
// change/reset when SIGNOUT_ALL_ON_PASSWORD_CHANGE=true (utils/markPasswordChanged).
// Every token issued before that moment (web, mobile, impersonate) stops
// working. Users without passwordChangedAt are never affected.
const { isSignoutAllEnabled } = require("../markPasswordChanged");

const PASSWORD_RESET_REQUIRED = "PASSWORD_RESET_REQUIRED";
const PASSWORD_CHANGED = "PASSWORD_CHANGED";

// Used by protect (401) and both login controllers (403)
const PASSWORD_RESET_REQUIRED_MSG =
  "For security, your password must be reset. Check your email for a reset link, or request a new one.";
const PASSWORD_CHANGED_MSG = "Your password was changed. Please log in again.";

// Why a stale token was rejected. Flag off → always the force-reset reply
// (identical to before). Flag on → force reset still pending keeps that reply;
// otherwise the password was changed/reset by the user.
const getStaleTokenError = (user) =>
  user?.mustResetPassword || !isSignoutAllEnabled()
    ? { code: PASSWORD_RESET_REQUIRED, message: PASSWORD_RESET_REQUIRED_MSG }
    : { code: PASSWORD_CHANGED, message: PASSWORD_CHANGED_MSG };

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
  PASSWORD_CHANGED,
  PASSWORD_CHANGED_MSG,
  getStaleTokenError,
  isTokenIssuedBeforePasswordReset,
};
