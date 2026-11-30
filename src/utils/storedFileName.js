const crypto = require("crypto");

/**
 * Unpredictable prefix for a stored file name: timestamp + 10 random digits.
 * Digits only, so fileAccess.displayName (strips a leading "<digits>-") still
 * gives the original name on local downloads.
 */
const uniquePrefix = () =>
  `${Date.now()}${String(crypto.randomInt(1e10)).padStart(10, "0")}`;

module.exports = { uniquePrefix };
