const express = require("express");
const cors = require("cors");
const path = require("path");

const adminRoutes = require("./src/routes/admin");
const brokerageAdminRoutes = require("./src/routes/brokerageAdminRoutes/brokerageAdminRoutes");
const officeAdminRoutes = require("./src/routes/officeAdminRoutes");
const teamRoutes = require("./src/routes/team/teamRoutes");
const authRoutes = require("./src/routes/externalUsers/auth");
const externalUsers = require("./src/routes/externalUsers/externalUsersRoutes");
const internalAuthRoutes = require("./src/routes/internalUsers/auth");
const uploadRoutes = require("./src/routes/profileUploadRoutes");
const errorHandler = require("./src/middleware/errorHandler");
const accountRoutes = require("./src/routes/accountsRoutes/accountsRoutes");
const bankRoutes = require("./src/routes/accountsRoutes/bankRoutes");
const coaRoutes = require("./src/routes/accountsRoutes/coaRoutes");
const formTemplateRoutes = require("./src/routes/formTemplateRoutes/formTemplateRoutes");
const buildingPortfolioRoutes = require("./src/routes/building/buildingPortfolioRoutes");
const inspectionMarketingRoutes = require("./src/routes/inspectionMarketingRoutes/inspectionMarketingRoutes");
const formUploadRoutes = require("./src/routes/uploadRoutes/uploadRoutes");
const workOrderRoutes = require("./src/routes/workOrderRoutes/workOrderRoutes");
const taskRoutes = require("./src/routes/taskRoutes/taskRoutes");
const todosRoutes = require("./src/routes/taskRoutes/todoRoutes");
const repairCategories = require("./src/routes/workOrderRoutes/repairCategoriesRoutes");
const woDynamicStatusRoutes = require("./src/routes/workOrderRoutes/woDynamicStatusRoutes");
const noteCategoryRoutes = require("./src/routes/notes&Documents/noteCategoryRoutes");
const internalUsers = require("./src/routes/internalUsers/internalUserRoutes");
const noteRoutes = require("./src/routes/notes&Documents/noteRoutes");
const documentRoutes = require("./src/routes/notes&Documents/DocumentRoutes");
const auditRoutes = require("./src/routes/auditRoutes/auditRoutes");
const auditFeedRoutes = require("./src/routes/auditRoutes/auditFeedRoutes");
const advertisingRoutes = require("./src/routes/advertising/advertisingRoutes");
const exportRoutes = require("./src/routes/exportRoutes/exportRoutes");
const notificationRoutes = require("./src/routes/notificationRoutes/notificationRoutes");
const notificationPreferenceRoutes = require("./src/routes/notificationRoutes/notificationPreferenceRoutes");
const pushTokenRoutes = require("./src/routes/notificationRoutes/pushTokenRoutes");
const conversationRoutes = require("./src/routes/communication/conversationRoutes");
const messageRoutes = require("./src/routes/communication/messageRoutes");
const ownerChatRoutes = require("./src/routes/communication/ownerChatRoutes");
const clerkChatRoutes = require("./src/routes/communication/clerkChatRoutes");
const vendorChatRoutes = require("./src/routes/communication/vendorChatRoutes");
const userPreferenceRoutes = require("./src/routes/userPreferenceRoutes/userPreferenceRoutes");
const contactRoutes = require("./src/routes/contactCards/contactCardRoutes");
const companyRoutes = require("./src/routes/contactCards/companyRoutes");
const paymentInfoRequestRoutes = require("./src/routes/contactCards/paymentInfoRequestRoutes");
const vendorTypeRoutes = require("./src/routes/contactCards/vendorTypeRoutes");
const searchRoutes = require("./src/routes/searchRoutes/searchRoutes");
const emailTemplateRoutes = require("./src/routes/Settings/emailTemplateRoutes");
const scopedForceResetRoutes = require("./src/routes/security/forceResetRoutes");
const fileAccessRoutes = require("./src/routes/fileAccess/fileAccessRoutes");
const allowedOrigins = require("./src/config/corsOrigins");

// const app = express();
// app.use(cors());
// app.use(express.json());

// Prod: Testing
const app = express();
// Render/Vercel sit behind a proxy — needed so rate limiting sees real user IPs
app.set("trust proxy", 1);
// Only our frontend(s) may call the API
// maxAge: browsers cache the preflight for 10 min (one less round trip per call)
// app.use(cors({ origin: allowedOrigins }));
app.use(cors({ origin: allowedOrigins, maxAge: 600 }));
app.use(express.json());
// Prod: Testing Ends

// Serve /uploads folder statically
// app.use("/uploads", express.static("uploads"));

// Production
const {
  countDirectUploadHit,
  blockEnforcedUploads,
  keyOfUploadsPath,
  uploadsStaticHeaders,
} = require("./src/utils/fileAccess");
// Folder-only hit counter (static + S3 fallback), logged every 10 min
app.use("/uploads", countDirectUploadHit);
// FILE_ACCESS_ENFORCE_FOLDERS: never serve enforced folders directly (static + S3)
app.use("/uploads", blockEnforcedUploads);
// Virus scan (static + S3 fallback); log-only until MALWARE_SCAN_ENFORCE
const { scanUploads } = require("./src/utils/malwareScan");
app.use("/uploads", scanUploads(keyOfUploadsPath));
app.use(
  "/uploads",
  express.static(path.join(__dirname, "uploads"), {
    setHeaders: uploadsStaticHeaders, // nosniff, disposition, CSP sandbox
  }),
);
// S3 mode: anything not on local disk → 302 to a short-lived signed S3 URL
const { s3UploadsRedirect } = require("./src/utils/storageService");
if (s3UploadsRedirect) app.use("/uploads", s3UploadsRedirect);

app.get("/", (req, res) => {
  res.send("API is working");
});

// Prod Testing:
// Health check for the hosting platform / quick "is it up?" test
app.get("/api/health", (req, res) => {
  res.json({ ok: true, env: process.env.NODE_ENV });
});

app.use("/api/auth", authRoutes);
app.use("/api/externalUsers", externalUsers);
app.use("/api/internalauth", internalAuthRoutes);
app.use("/api/internalUsers", internalUsers);
app.use("/api/admin", adminRoutes);
app.use("/api/brokerageAdmin", brokerageAdminRoutes);
app.use("/api/officeAdmin", officeAdminRoutes);
app.use("/api/teams", teamRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/accounts", accountRoutes);
app.use("/api/chart-of-accounts", coaRoutes);
app.use("/api/banks", bankRoutes);
app.use("/api/forms/templates", formTemplateRoutes);
app.use("/api/forms/uploads", formUploadRoutes);
app.use("/api/submissions", buildingPortfolioRoutes);
app.use("/api/submissions", inspectionMarketingRoutes);
app.use("/api/work-orders", workOrderRoutes);
app.use("/api/tasks", taskRoutes);
app.use("/api/todos", todosRoutes);
app.use("/api/categories", repairCategories);
app.use("/api/work-orders/dynamicstatuses", woDynamicStatusRoutes);
app.use("/api/note-categories", noteCategoryRoutes);
app.use("/api/notes", noteRoutes);
app.use("/api/documents", documentRoutes);
app.use("/api/audit", auditRoutes);
app.use("/api/audits", auditFeedRoutes);
app.use("/api/advertising", advertisingRoutes);
app.use("/api/download", exportRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/notification-preferences", notificationPreferenceRoutes);
app.use("/api/push-tokens", pushTokenRoutes);
app.use("/api/conversations", conversationRoutes);
app.use("/api/messages", messageRoutes);
app.use("/api/owner-chats", ownerChatRoutes);
app.use("/api/clerk-chats", clerkChatRoutes);
app.use("/api/vendor-chats", vendorChatRoutes);
app.use("/api", userPreferenceRoutes);
app.use("/api/contacts", contactRoutes);
app.use("/api/companies", companyRoutes);
app.use("/api/payment-info-requests", paymentInfoRequestRoutes);
app.use("/api/vendor-types", vendorTypeRoutes);
app.use("/api/search", searchRoutes);
app.use("/api/email-templates", emailTemplateRoutes);
app.use("/api/security/force-reset", scopedForceResetRoutes);
app.use("/api/files", fileAccessRoutes);

app.use(errorHandler);

module.exports = app;
