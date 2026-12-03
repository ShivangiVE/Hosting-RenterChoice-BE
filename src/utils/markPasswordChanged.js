// Shared by every flow that sets a new password (change password, OTP reset,
// reset link). Does NOT save.
//
// Always: ends every web session (internal + external), as before.
// Flag SIGNOUT_ALL_ON_PASSWORD_CHANGE=true: also sets passwordChangedAt, so
// every token issued before now (web, mobile, impersonate) is rejected by
// protect + the socket handshake (utils/forceReset/sessionCheck).

const isSignoutAllEnabled = () =>
  process.env.SIGNOUT_ALL_ON_PASSWORD_CHANGE === "true";

// Whole seconds: JWT iat is in seconds, so a token issued right after this
// (same second) still passes the strict `iat < changedAt` check.
const getPasswordChangedAt = () =>
  new Date(Math.floor(Date.now() / 1000) * 1000);

const markPasswordChanged = (user) => {
  user.internalWebSessionVersion += 1;
  user.externalWebSessionVersion += 1;

  if (isSignoutAllEnabled()) {
    user.passwordChangedAt = getPasswordChangedAt();
  }

  return user;
};

module.exports = {
  markPasswordChanged,
  isSignoutAllEnabled,
  getPasswordChangedAt,
};
