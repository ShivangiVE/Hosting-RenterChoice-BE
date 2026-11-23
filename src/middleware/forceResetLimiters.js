const { rateLimit, ipKeyGenerator } = require("express-rate-limit");

// Force-reset rate limits. Each router calls createForceResetLimiters() once,
// so the Master Admin (/api/admin) and scoped (/api/security) routes keep
// separate counters. Must be used AFTER protect: the key is the logged-in user
// (IP only as a fallback, normalised for IPv6 by ipKeyGenerator).

const byUser = (req) =>
  req.user?._id ? String(req.user._id) : ipKeyGenerator(req.ip);

const createForceResetLimiters = () => ({
  forceResetExecuteLimiter: rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 5,
    keyGenerator: byUser,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      status: false,
      message: "Too many force reset attempts. Please try again later.",
    },
  }),

  sendResetLinkLimiter: rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    keyGenerator: byUser,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      status: false,
      message: "Too many reset link requests. Please try again later.",
    },
  }),
});

module.exports = { createForceResetLimiters, byUser };
