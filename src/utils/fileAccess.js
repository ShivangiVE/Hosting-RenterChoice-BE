const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const WorkOrder = require("../models/WorkOrder");
const ServiceAgreement = require("../models/ServiceAgreement");
const Document = require("../models/Notes&Documents/Document");
const Invoice = require("../models/Accounts/Invoice");
const Task = require("../models/tasks/Task");
const Todo = require("../models/tasks/Todo");
const {
  canAccessRepairEntity,
  canAccessLinkedRecord,
} = require("./repairScope");
const { findTaskInScope, findTodoInScope } = require("./taskScope");
const {
  assertVendorCanAccessDocument,
  vendorCanViewAttachments,
} = require("./vendorGuards");
const {
  getOwnerDocumentScope,
  ownerCanAccessDocument,
} = require("./ownerDocumentScope");
const {
  TEAM_ROLES,
  ACCOUNTS_ROLES,
  BROKERAGE_ROLES,
  WORK_ORDER_AND_VENDOR_ROLES,
} = require("../constants/roles");
const { brokerageParentScopes } = require("./invoiceBrokerageScope");
const {
  isS3,
  SIGNED_TTL,
  presignGetWithHeaders,
} = require("./storageService");
const { isEnforced } = require("../config/featureFlags");

/**
 * Who may open an uploaded file, and short-lived signed links to it.
 *
 * Access = ANY record holding that exact URL passes the existing rule for
 * its type (same helpers / role lists as the record's own endpoints).
 * Nothing here logs tokens, signatures, query strings, emails or file names.
 */

// Same folder express.static serves (app.js) and multer writes to
const UPLOADS_ROOT = path.resolve(__dirname, "../../uploads");

// ─── Keys ───────────────────────────────────────────────────────────────────

/**
 * "/uploads/a/b.pdf" or "uploads/a/b.pdf" → "uploads/a/b.pdf".
 * null for anything else: full URLs, "//host", other prefixes, query or
 * hash, backslashes, NUL, empty / "." / ".." segments (also when %-encoded).
 */
const toKey = (url) => {
  if (typeof url !== "string") return null;
  const raw = url.trim();
  if (!raw || raw.length > 1024) return null;
  if (/[\\\0?#]/.test(raw) || raw.startsWith("//")) return null;

  const key = raw.startsWith("/") ? raw.slice(1) : raw;
  if (!key.startsWith("uploads/")) return null;

  let decoded;
  try {
    decoded = decodeURIComponent(key);
  } catch {
    return null;
  }
  if (/[\\\0]/.test(decoded)) return null;

  const bad = (seg) => seg === "" || seg === "." || seg === "..";
  if (key.split("/").some(bad) || decoded.split("/").some(bad)) return null;

  return key;
};

/** "uploads/Repair/workOrders/x" → "Repair/workOrders"; "uploads/documents/x" → "documents" */
const folderOf = (key) => {
  const parts = key.split("/");
  if (parts[1] === "Repair") return parts.length >= 4 ? `Repair/${parts[2]}` : null;
  return parts.length >= 3 ? parts[1] : null;
};

// Stored values are "/uploads/…"; accept the bare key too
const storedForms = (key) => [`/${key}`, key];

// ─── Access rules (existing helpers only) ───────────────────────────────────

const INTERNAL_TASK_ROLES = ["Admin", "OfficeAdmin", ...TEAM_ROLES]; // task / todo routes
const DOCUMENT_ROLES = ["Admin", "OfficeAdmin", ...TEAM_ROLES, "Vendor", "Owner"]; // view-url route
const DOCUMENT_EXTERNAL_ROLES = ["Vendor", "Owner", "Tenant"]; // DocumentController
const MAX_RECORDS = 25; // per model, per lookup

const idStr = (v) => String(v && v._id ? v._id : v);
const sameUser = (a, user) => a != null && idStr(a) === String(user._id);

/** Brokerage roles: parent WO / SA must belong to their own brokerage */
const invoiceInBrokerage = async (user, invoice) => {
  const scopes = await brokerageParentScopes(user);
  if (!scopes) return false;
  if (invoice.workOrder) {
    const id = idStr(invoice.workOrder);
    if (!mongoose.isValidObjectId(id)) return false;
    return Boolean(await WorkOrder.exists({ _id: id, ...scopes.wo }));
  }
  if (invoice.serviceAgreement) {
    const id = idStr(invoice.serviceAgreement);
    if (!mongoose.isValidObjectId(id)) return false;
    return Boolean(await ServiceAgreement.exists({ _id: id, ...scopes.sa }));
  }
  return false;
};

/**
 * Invoice rule: vendor → own invoice; brokerage roles → parent WO / SA in
 * their brokerage; other accounts roles → parent WO / SA in team scope
 */
const canAccessInvoice = async (req, invoice) => {
  const { user } = req;
  if (user.role === "Vendor") return sameUser(invoice.vendor, user);
  if (!ACCOUNTS_ROLES.includes(user.role)) return false;
  if (BROKERAGE_ROLES.includes(user.role)) {
    return invoiceInBrokerage(user, invoice);
  }
  if (invoice.workOrder) {
    return canAccessRepairEntity(req, "workOrder", idStr(invoice.workOrder));
  }
  if (invoice.serviceAgreement) {
    return canAccessRepairEntity(
      req,
      "serviceAgreement",
      idStr(invoice.serviceAgreement),
    );
  }
  return false;
};

/** Document rule = route roles + DocumentController.getDocumentViewUrl checks */
const canAccessDocument = async (req, document) => {
  const { user } = req;
  if (!DOCUMENT_ROLES.includes(user.role)) return false;
  if (user.role === "Vendor") {
    try {
      await assertVendorCanAccessDocument(document, user._id);
      return true;
    } catch {
      return false;
    }
  }
  if (user.role === "Owner") return ownerCanAccessDocument(document, user._id);
  if (!DOCUMENT_EXTERNAL_ROLES.includes(user.role)) {
    return canAccessLinkedRecord(req, document);
  }
  return false;
};

const attachmentMeta = (doc, urls, field = "url", nameField = "name") => {
  const att = (doc.attachments || []).find((a) => urls.includes(a[field]));
  return att
    ? { name: att[nameField], mimeType: att.mimeType }
    : {};
};

/**
 * recordType → { find(urls), check(req, doc), meta(doc, urls) }.
 * find returns lean docs holding one of the URLs.
 */
const RECORD_TYPES = {
  workOrder: {
    find: (urls) =>
      WorkOrder.find({
        $or: [{ "attachments.url": { $in: urls } }, { fileUrl: { $in: urls } }],
      })
        .select(
          "_id source createdBy building attachments workOrderType vendor vendorResponse vendorResponses",
        )
        .limit(MAX_RECORDS)
        .lean(),
    check: async (req, wo) => {
      const { user } = req;
      // Owner: own requests only, on a building in their scope (owner portal rule)
      if (user.role === "Owner") {
        if (wo.source !== "owner" || !sameUser(wo.createdBy, user)) return false;
        const { buildingIds } = await getOwnerDocumentScope(user._id);
        return buildingIds.some((b) => String(b) === String(wo.building));
      }
      if (user.role === "Vendor") {
        return vendorCanViewAttachments(user, wo, "workOrder");
      }
      if (!WORK_ORDER_AND_VENDOR_ROLES.includes(user.role)) return false;
      return canAccessRepairEntity(req, "workOrder", idStr(wo._id));
    },
    meta: (wo, urls) => attachmentMeta(wo, urls),
  },

  serviceAgreement: {
    find: (urls) =>
      ServiceAgreement.find({
        $or: [{ "attachments.url": { $in: urls } }, { fileUrl: { $in: urls } }],
      })
        .select("_id attachments vendor vendorResponse vendorResponses")
        .limit(MAX_RECORDS)
        .lean(),
    check: async (req, sa) => {
      if (req.user.role === "Vendor") {
        return vendorCanViewAttachments(req.user, sa, "serviceAgreement");
      }
      if (!WORK_ORDER_AND_VENDOR_ROLES.includes(req.user.role)) return false;
      return canAccessRepairEntity(req, "serviceAgreement", idStr(sa._id));
    },
    meta: (sa, urls) => attachmentMeta(sa, urls),
  },

  document: {
    find: (urls) =>
      Document.find({ fileUrl: { $in: urls } })
        .populate("workOrder", "vendor") // vendor guard reads workOrder.vendor
        .limit(MAX_RECORDS)
        .lean(),
    check: canAccessDocument,
    meta: (doc) => ({ name: doc.fileName, mimeType: doc.mimeType }),
  },

  invoice: {
    find: (urls) =>
      Invoice.find({ fileUrl: { $in: urls } })
        .select("_id vendor workOrder serviceAgreement originalFileName mimeType")
        .limit(MAX_RECORDS)
        .lean(),
    check: canAccessInvoice,
    meta: (inv) => ({ name: inv.originalFileName, mimeType: inv.mimeType }),
  },

  task: {
    find: (urls) =>
      Task.find({ "attachments.fileUrl": { $in: urls } })
        .select("_id attachments")
        .limit(MAX_RECORDS)
        .lean(),
    check: async (req, task) =>
      INTERNAL_TASK_ROLES.includes(req.user.role) &&
      Boolean(await findTaskInScope(req, idStr(task._id), "_id")),
    meta: (task, urls) => attachmentMeta(task, urls, "fileUrl", "fileName"),
  },

  todo: {
    find: (urls) =>
      Todo.find({ "attachments.fileUrl": { $in: urls } })
        .select("_id attachments")
        .limit(MAX_RECORDS)
        .lean(),
    check: async (req, todo) =>
      INTERNAL_TASK_ROLES.includes(req.user.role) &&
      Boolean(await findTodoInScope(req, idStr(todo._id), "_id")),
    meta: (todo, urls) => attachmentMeta(todo, urls, "fileUrl", "fileName"),
  },
};

// Folder → record types that store files there
const FOLDER_RECORDS = {
  "Repair/workOrders": ["workOrder", "document"],
  "Repair/serviceAgreements": ["serviceAgreement"],
  "Repair/invoices": ["invoice", "document"],
  "Repair/tasks": ["task"],
  "Repair/todos": ["todo"],
  documents: ["document"],
};

// Public tier: no record check (unchanged)
const PUBLIC_FOLDERS = new Set(["avatars", "advertising"]);

/**
 * May req.user open this key?
 * → { allowed, folder, recordType, reason, meta: { name, mimeType } }
 * reason: public_folder | granted | denied_folder | no_record | out_of_scope
 */
const canAccessFile = async (req, key) => {
  const folder = folderOf(key);
  if (folder && PUBLIC_FOLDERS.has(folder)) {
    return { allowed: true, folder, recordType: null, reason: "public_folder", meta: {} };
  }

  const types = FOLDER_RECORDS[folder];
  if (!types) {
    // forms + anything unknown
    return {
      allowed: false,
      folder: folder || "unknown",
      recordType: null,
      reason: "denied_folder",
      meta: {},
    };
  }

  const urls = storedForms(key);
  let firstMeta = null;
  let firstType = null;

  for (const type of types) {
    const rule = RECORD_TYPES[type];
    const docs = await rule.find(urls);
    for (const doc of docs) {
      const meta = rule.meta(doc, urls);
      if (!firstMeta) {
        firstMeta = meta;
        firstType = type;
      }
      if (await rule.check(req, doc)) {
        return { allowed: true, folder, recordType: type, reason: "granted", meta };
      }
    }
  }

  return {
    allowed: false,
    folder,
    recordType: firstType || types.join("|"),
    reason: firstMeta ? "out_of_scope" : "no_record",
    meta: firstMeta || {},
  };
};

/** One JSON line per denied (or would-be denied) request — ids and folder only */
const logAccessDecision = (req, decision, enforced) => {
  console.warn(
    JSON.stringify({
      event: enforced ? "file_access_denied" : "file_access_would_deny",
      userId: req.user?._id ? String(req.user._id) : null,
      role: req.user?.role || null,
      folder: decision.folder,
      recordType: decision.recordType,
      reason: decision.reason,
    }),
  );
};

// ─── Response headers ───────────────────────────────────────────────────────

// Shown in the browser; everything else downloads
const INLINE_TYPES = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  pdf: "application/pdf",
  mp4: "video/mp4",
  mov: "video/quicktime",
};

const ATTACHMENT_TYPES = {
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  txt: "text/plain",
  heic: "image/heic",
  heif: "image/heif",
};

// A stored (client-sent) type is never trusted for anything a browser runs
const UNSAFE_TYPE_RE = /html|xml|svg|javascript|ecmascript|x-sh|php/i;
const VALID_TYPE_RE = /^[\w.+-]+\/[\w.+-]+$/;

const extOf = (name) => {
  const m = /\.([a-z0-9]+)$/i.exec(name || "");
  return m ? m[1].toLowerCase() : "";
};

const isInlineName = (name) => Boolean(INLINE_TYPES[extOf(name)]);

/** Known extension → fixed type; else a safe stored type; else octet-stream */
const contentTypeFor = (key, storedType) => {
  const ext = extOf(key);
  if (INLINE_TYPES[ext]) return INLINE_TYPES[ext];
  if (ATTACHMENT_TYPES[ext]) return ATTACHMENT_TYPES[ext];
  if (
    typeof storedType === "string" &&
    VALID_TYPE_RE.test(storedType) &&
    !UNSAFE_TYPE_RE.test(storedType)
  ) {
    return storedType;
  }
  return "application/octet-stream";
};

// Stored name without the "<timestamp>-" upload prefix
const displayName = (key, name) => {
  const base = name || path.posix.basename(key).replace(/^\d{10,}-/, "");
  return base || "file";
};

const rfc5987 = (value) =>
  encodeURIComponent(value).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * inline (images / pdf / video, decided by the key's extension) or attachment
 * (always, when `download`); RFC 5987 filename
 */
const dispositionFor = (key, name, download = false) => {
  const type = !download && isInlineName(key) ? "inline" : "attachment";
  const filename = displayName(key, name);
  const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${type}; filename="${ascii}"; filename*=UTF-8''${rfc5987(filename)}`;
};

const isPdfName = (name) => extOf(name) === "pdf";

/** Headers for /api/files/raw */
const setSignedFileHeaders = (res, key, { name, mimeType, download } = {}) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Type", contentTypeFor(key, mimeType));
  res.setHeader("Content-Disposition", dispositionFor(key, name, download));
  // Chrome / Edge refuse to render a sandboxed PDF in their viewer
  if (!isPdfName(key)) res.setHeader("Content-Security-Policy", "sandbox");
  res.setHeader("Cache-Control", "private, max-age=300");
};

/** express.static setHeaders for /uploads (type and caching unchanged) */
const uploadsStaticHeaders = (res, filePath) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (!isInlineName(filePath)) res.setHeader("Content-Disposition", "attachment");
  if (!isPdfName(filePath)) res.setHeader("Content-Security-Policy", "sandbox");
};

// ─── Direct /uploads hit counter (folder only) ──────────────────────────────

const COUNTED_FOLDERS = new Set([
  ...Object.keys(FOLDER_RECORDS),
  ...PUBLIC_FOLDERS,
  "forms",
]);
const COUNTER_WINDOW_MS = 10 * 60 * 1000;
const directHits = new Map();
let counterTimer = null;

const flushDirectHits = () => {
  if (!directHits.size) return;
  console.log(
    JSON.stringify({
      event: "uploads_direct_hits",
      windowMinutes: COUNTER_WINDOW_MS / 60000,
      counts: Object.fromEntries(directHits),
    }),
  );
  directHits.clear();
};

/** Middleware in front of /uploads: counts hits per folder, logs every 10 min */
const countDirectUploadHit = (req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD") {
    const key = toKey(`/uploads${req.path}`);
    const folder = key ? folderOf(key) : null;
    const label = folder && COUNTED_FOLDERS.has(folder) ? folder : "other";
    directHits.set(label, (directHits.get(label) || 0) + 1);

    if (!counterTimer) {
      counterTimer = setInterval(flushDirectHits, COUNTER_WINDOW_MS);
      counterTimer.unref();
    }
  }
  next();
};

// ─── Direct /uploads block (enforced folders only) ─────────────────────────

/**
 * Key of a /uploads request path, normalised the way express.static and
 * the S3 fallback would resolve it ("//", "/./" and "\" collapse), so an odd
 * spelling of an enforced folder can't get served. null for ".." / bad encoding
 * (static and the S3 fallback refuse those themselves).
 */
const keyOfUploadsPath = (reqPath) => {
  let decoded;
  try {
    decoded = decodeURIComponent(String(reqPath || ""));
  } catch {
    return null;
  }
  const segs = decoded.split(/[\\/]+/).filter((s) => s && s !== ".");
  if (!segs.length || segs.includes("..")) return null;
  // folderOf matches "Repair" exactly; a case-insensitive disk would serve "repair/…"
  if (segs[0].toLowerCase() === "repair") segs[0] = "Repair";
  return ["uploads", ...segs].join("/");
};

/** Folder of a /uploads request path (see keyOfUploadsPath), or null */
const folderOfUploadsPath = (reqPath) => {
  const key = keyOfUploadsPath(reqPath);
  return key ? folderOf(key) : null;
};

/** Login page for blocked browser navigations, or null (→ 404) */
const loginRedirectUrl = () => {
  const base = (process.env.FRONTEND_URL || process.env.CLIENT_URL || "").replace(/\/+$/, "");
  return /^https?:\/\//i.test(base) ? `${base}/login` : null;
};

/**
 * Mounted on /uploads after the hit counter, before express.static and the
 * S3 fallback. Enforced folder → never served: a top-level browser navigation
 * (Accept includes text/html) is sent to the login page, anything else 404.
 * Non-enforced folders pass through unchanged.
 */
const blockEnforcedUploads = (req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();

  const folder = folderOfUploadsPath(req.path);
  if (!folder || !isEnforced(folder)) return next();

  logAccessDecision(
    req,
    { folder, recordType: null, reason: "direct_uploads" },
    true,
  );
  res.set("Cache-Control", "private, no-store");

  const login = /text\/html/i.test(req.get("Accept") || "") ? loginRedirectUrl() : null;
  if (login) return res.redirect(302, login);
  return res.status(404).json({ status: false, message: "File not found" });
};

// ─── Signing ────────────────────────────────────────────────────────────────

let cachedSecret = null;

/** FILE_URL_SECRET, else a key derived from JWT_SECRET (one warning) */
const getSigningSecret = () => {
  if (cachedSecret) return cachedSecret;

  if (process.env.FILE_URL_SECRET) {
    cachedSecret = Buffer.from(process.env.FILE_URL_SECRET, "utf8");
  } else if (process.env.JWT_SECRET) {
    cachedSecret = Buffer.from(
      crypto.hkdfSync(
        "sha256",
        process.env.JWT_SECRET,
        "renterchoice-file-url",
        "file-url-signing-v1",
        32,
      ),
    );
    console.warn(
      "FILE_URL_SECRET is not set; signing file links with a key derived from JWT_SECRET",
    );
  } else {
    throw new Error("FILE_URL_SECRET (or JWT_SECRET) must be set to sign file links");
  }
  return cachedSecret;
};

// The download flag is part of the signature (plain links sign as before)
const hmac = (key, exp, download = false) =>
  crypto
    .createHmac("sha256", getSigningSecret())
    .update(download ? `${key}|${exp}|download` : `${key}|${exp}`)
    .digest("base64url");

/**
 * Check a local signed link. → { ok: true, key } | { ok: false, reason }
 * (reason is for tests only — callers answer 404 without detail)
 */
const verifyLocalSignature = (k, e, s, nowMs = Date.now(), download = false) => {
  const key = toKey(k);
  if (!key) return { ok: false, reason: "bad_key" };
  if (typeof e !== "string" || !/^\d{1,12}$/.test(e)) {
    return { ok: false, reason: "bad_expiry" };
  }
  const exp = Number(e);
  const now = Math.floor(nowMs / 1000);
  if (exp < now) return { ok: false, reason: "expired" };
  if (exp - now > SIGNED_TTL + 60) return { ok: false, reason: "bad_expiry" };
  if (typeof s !== "string" || !s) return { ok: false, reason: "bad_signature" };

  const expected = Buffer.from(hmac(key, exp, download));
  const given = Buffer.from(s);
  if (
    given.length !== expected.length ||
    !crypto.timingSafeEqual(given, expected)
  ) {
    return { ok: false, reason: "bad_signature" };
  }
  return { ok: true, key };
};

/** Absolute local path under uploads/, or null if it escapes the folder */
const localPathFor = (key) => {
  const p = path.resolve(UPLOADS_ROOT, key.slice("uploads/".length));
  return p.startsWith(UPLOADS_ROOT + path.sep) ? p : null;
};

const serverBaseUrl = () => {
  const base = process.env.SERVER_PUBLIC_URL;
  if (!base) {
    throw new Error("SERVER_PUBLIC_URL environment variable is not configured");
  }
  return base.replace(/\/+$/, "");
};

/** Local raw link (absolute — some callers open it as-is) */
const signLocalUrl = (key, nowMs = Date.now(), download = false) => {
  const exp = Math.floor(nowMs / 1000) + SIGNED_TTL;
  const query = new URLSearchParams({
    k: key,
    e: String(exp),
    s: hmac(key, exp, download),
    ...(download && { d: "1" }),
  });
  return {
    url: `${serverBaseUrl()}/api/files/raw?${query.toString()}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
};

/**
 * Short-lived link to a key → { url, expiresAt }.
 * S3: presigned GET with type / disposition overrides; a file still on local
 * disk (served before the S3 fallback today) gets a local raw link instead.
 * Local: /api/files/raw?k=&e=&s= (HMAC-SHA256 over key|exp).
 * `download`: the link is served as an attachment (local links add d=1).
 */
const signFileUrl = async (
  key,
  { name, mimeType } = {},
  { download = false } = {},
) => {
  if (isS3) {
    const localPath = localPathFor(key);
    if (!localPath || !fs.existsSync(localPath)) {
      const url = await presignGetWithHeaders(key, {
        contentType: contentTypeFor(key, mimeType),
        disposition: dispositionFor(key, name, download),
        cacheControl: "private, max-age=300",
      });
      return {
        url,
        expiresAt: new Date(Date.now() + SIGNED_TTL * 1000).toISOString(),
      };
    }
  }
  return signLocalUrl(key, Date.now(), download);
};

module.exports = {
  toKey,
  folderOf,
  canAccessFile,
  canAccessInvoice,
  logAccessDecision,
  signFileUrl,
  verifyLocalSignature,
  localPathFor,
  setSignedFileHeaders,
  uploadsStaticHeaders,
  countDirectUploadHit,
  blockEnforcedUploads,
  keyOfUploadsPath,
  // exported for tests
  folderOfUploadsPath,
  contentTypeFor,
  dispositionFor,
  isInlineName,
  signLocalUrl,
};
