const emailService = require("../emailService");

/**
 * Queue template registry: name → send(to, data).
 * Each entry wraps an EXISTING send* function in emailService, so the email
 * content stays in one place. `to` is the job's recipient; `data` is the
 * decrypted payload given to enqueueEmail. `to` always wins over data.to.
 */
const TEMPLATES = Object.freeze({
  passwordChanged: {
    send: (to, data) =>
      emailService.sendPasswordChangedEmail({ to, name: data.name }),
  },
  forgotPasswordOtp: {
    send: (to, data) => emailService.sendForgotPasswordOTPEmail(to, data.otp),
  },
  teamAdminInvite: {
    // data: { name, teamName, roleLabel, link }
    send: (to, data) => emailService.sendTeamAdminInviteEmail({ ...data, to }),
  },
  ownerPortfolioInvite: {
    // data: { name, portfolioName, portfolioNumber, signupUrl }
    send: (to, data) =>
      emailService.sendOwnerPortfolioInviteEmail({ ...data, to }),
  },
  ownerAddedToPortfolio: {
    // data: { name, portfolioName, portfolioNumber, loginUrl }
    send: (to, data) =>
      emailService.sendOwnerAddedToPortfolioEmail({ ...data, to }),
  },
  forceReset: {
    // data: { name, link, expiresInHours }
    send: (to, data) => emailService.sendForceResetEmail({ ...data, to }),
  },
  portfolioDeactivatedNotice: {
    // to: comma-separated admin emails; data: { owner, portfolios }
    send: (to, data) =>
      emailService.sendPortfolioDeactivatedNotice({
        admins: String(to)
          .split(",")
          .map((email) => ({ email: email.trim() })),
        owner: data.owner,
        portfolios: data.portfolios || [],
      }),
  },
});

const EMAIL_TEMPLATE_NAMES = Object.keys(TEMPLATES);

const getTemplate = (name) =>
  Object.prototype.hasOwnProperty.call(TEMPLATES, name)
    ? TEMPLATES[name]
    : null;

module.exports = { EMAIL_TEMPLATE_NAMES, getTemplate };
