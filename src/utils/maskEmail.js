// Log-safe helpers: never print a full address or a link.

// "zishan@gmail.com" → "z***@gmail.com". Comma-separated lists are masked
// one by one. Anything that isn't an address becomes "***".
const maskEmail = (value) =>
  String(value || "")
    .split(",")
    .map((part) => {
      const email = part.trim();
      const at = email.lastIndexOf("@");
      if (at < 1) return "***";
      return `${email[0]}***${email.slice(at)}`;
    })
    .join(", ");

const EMAIL_RE = /[^\s<>"',;:()]+@[^\s<>"',;:()]+\.[A-Za-z]{2,}/g;
const URL_RE = /https?:\/\/\S+/gi;

// For error messages that end up in logs / lastError
const scrubSensitive = (text) =>
  String(text || "")
    .replace(URL_RE, "[link]")
    .replace(EMAIL_RE, (email) => maskEmail(email));

module.exports = { maskEmail, scrubSensitive };
