const nodemailer = require("nodemailer");

// Shared pool + timeouts for every provider:
// reuse authenticated SMTP connections and fail fast on a stuck server.
const POOL_OPTS = {
  pool: true,
  maxConnections: 3,
  connectionTimeout: 10000,
  greetingTimeout: 10000,
  socketTimeout: 20000,
};

// EMAIL_PROVIDER → nodemailer transport options (credentials from env only)
const providers = {
  gmail: () => ({
    service: "Gmail",
    auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS },
  }),
  // Amazon SES via its SMTP interface (SES SMTP credentials, not AWS access keys)
  ses: () => ({
    host: `email-smtp.${process.env.SES_REGION || process.env.AWS_REGION}.amazonaws.com`,
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: process.env.SES_SMTP_USER, pass: process.env.SES_SMTP_PASS },
  }),
  // Generic SMTP for dev/testing (Ethereal, Mailpit, MailHog, ...)
  smtp: () => ({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      : undefined,
  }),
};

const PROVIDER = (process.env.EMAIL_PROVIDER || "gmail").toLowerCase();

if (!providers[PROVIDER]) {
  throw new Error(
    `Unknown EMAIL_PROVIDER: "${PROVIDER}". Use one of: ${Object.keys(providers).join(", ")}`,
  );
}

// SES SMTP usernames are access key ids, so the sender must be set explicitly
if (PROVIDER === "ses" && !process.env.EMAIL_FROM) {
  throw new Error(
    "EMAIL_FROM is required when EMAIL_PROVIDER=ses (must be an SES-verified address)",
  );
}

const transporter = nodemailer.createTransport({
  ...POOL_OPTS,
  ...providers[PROVIDER](),
});

const fromAddress = process.env.EMAIL_FROM || process.env.EMAIL_USER;
const from = `"${process.env.EMAIL_FROM_NAME || "Renters Choice"}" <${fromAddress}>`;

// Provider name only — never log credentials
console.log(`Email provider: ${PROVIDER}`);

module.exports = { transporter, from, provider: PROVIDER };
