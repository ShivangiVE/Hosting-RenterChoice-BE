// Shared "set a new password" rule (accept-invite, password-reset link):
// at least 8 chars with a letter and a number
const STRONG_PASSWORD = /^(?=.*[A-Za-z])(?=.*\d).{8,128}$/;

const STRONG_PASSWORD_MESSAGE =
  "Password must be at least 8 characters and include a letter and a number";

module.exports = { STRONG_PASSWORD, STRONG_PASSWORD_MESSAGE };
