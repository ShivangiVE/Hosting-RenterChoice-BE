const crypto = require("crypto");
const { hashToken } = require("../inviteToken");

const DEFAULT_TTL_HOURS = 72;
// FE route for the reset-link page (/reset-password is the FE's OTP page)
const DEFAULT_RESET_PATH = "/password-reset";

const getResetTokenTtlHours = () => {
  const n = Number.parseInt(process.env.FORCE_RESET_TOKEN_TTL_HOURS, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TTL_HOURS;
};

const getResetTokenTtlMs = () => getResetTokenTtlHours() * 60 * 60 * 1000;

/**
 * One-time password-reset token.
 * - `token` goes ONLY into the email link (never stored or logged).
 * - `tokenHash` is stored on the user (User.resetTokenHash).
 * Single use: the set-new-password update $unsets the hash.
 */
const createResetToken = () => {
  const token = crypto.randomBytes(32).toString("hex");
  return {
    token,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + getResetTokenTtlMs()),
  };
};

// createResetToken() output: 64 lowercase hex chars
const isResetTokenFormat = (token) => /^[a-f0-9]{64}$/.test(String(token || ""));

const hashResetToken = (token) => hashToken(token);

const buildResetLink = (token) => {
  const base = (process.env.FRONTEND_URL || process.env.CLIENT_URL || "").replace(
    /\/+$/,
    "",
  );
  if (!base) throw new Error("FRONTEND_URL / CLIENT_URL is not configured");

  const rawPath = process.env.PASSWORD_RESET_PATH || DEFAULT_RESET_PATH;
  const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return `${base}${path}?token=${encodeURIComponent(token)}`;
};

module.exports = {
  getResetTokenTtlHours,
  getResetTokenTtlMs,
  createResetToken,
  isResetTokenFormat,
  hashResetToken,
  buildResetLink,
};
