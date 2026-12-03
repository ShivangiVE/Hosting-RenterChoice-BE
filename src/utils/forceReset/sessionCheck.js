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

const isIssuedBefore = (decoded, date) => {
  if (!date) return false;
  const sec = Math.floor(new Date(date).getTime() / 1000);
  // jsonwebtoken always sets iat; a token without one is treated as old
  return typeof decoded?.iat !== "number" || decoded.iat < sec;
};

const isTokenIssuedBeforePasswordReset = (decoded, user) =>
  isIssuedBefore(decoded, user?.passwordChangedAt);

// Deactivated account: every token stops working. Missing / null isActive = active.
const ACCOUNT_DEACTIVATED = "ACCOUNT_DEACTIVATED";
const ACCOUNT_DEACTIVATED_MSG = "Your account has been deactivated.";
const isAccountDeactivated = (user) => user?.isActive === false;

// sessionsRevokedAt is set by utils/endUserSessions (deactivation, last active
// portfolio gone): tokens issued before it are rejected, also after reactivation.
const SESSION_REVOKED_CODE = "SESSION_REPLACED";
const SESSION_REVOKED_MSG = "Your session has ended. Please log in again.";
const isTokenIssuedBeforeRevocation = (decoded, user) =>
  isIssuedBefore(decoded, user?.sessionsRevokedAt);

module.exports = {
  ACCOUNT_DEACTIVATED,
  ACCOUNT_DEACTIVATED_MSG,
  isAccountDeactivated,
  SESSION_REVOKED_CODE,
  SESSION_REVOKED_MSG,
  isTokenIssuedBeforeRevocation,
  PASSWORD_RESET_REQUIRED,
  PASSWORD_RESET_REQUIRED_MSG,
  PASSWORD_CHANGED,
  PASSWORD_CHANGED_MSG,
  getStaleTokenError,
  isTokenIssuedBeforePasswordReset,
};
