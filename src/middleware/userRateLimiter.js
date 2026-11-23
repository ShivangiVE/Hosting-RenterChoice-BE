const { rateLimit } = require("express-rate-limit");
const { byUser } = require("./forceResetLimiters");

// Per-user rate limiter. Must be used AFTER protect: the key is the logged-in
// user (IP only as a fallback). Each call creates its own counter.
const createUserLimiter = ({ windowMs, max, message }) =>
  rateLimit({
    windowMs,
    max,
    keyGenerator: byUser,
    standardHeaders: true,
    legacyHeaders: false,
    statusCode: 429,
    message: { status: false, message, code: "RATE_LIMITED" },
  });

module.exports = { createUserLimiter };
