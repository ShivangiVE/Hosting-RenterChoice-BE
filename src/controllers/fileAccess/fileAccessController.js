const fs = require("fs");
const { sendSuccess, sendError } = require("../../utils/response");
const { isEnforced } = require("../../config/featureFlags");
const {
  toKey,
  canAccessFile,
  logAccessDecision,
  signFileUrl,
  verifyLocalSignature,
  localPathFor,
  setSignedFileHeaders,
} = require("../../utils/fileAccess");

const MAX_BATCH = 50;
const BATCH_CONCURRENCY = 10;

/**
 * One URL → { url, expiresAt } | { invalid: true } | { denied: true }.
 * Folder not enforced: a deny is logged and the link is still returned.
 */
const resolveFileLink = async (req, url, download = false) => {
  const key = toKey(url);
  if (!key) return { invalid: true };

  const decision = await canAccessFile(req, key);
  if (!decision.allowed) {
    const enforced = isEnforced(decision.folder);
    logAccessDecision(req, decision, enforced);
    if (enforced) return { denied: true };
  }
  return signFileUrl(key, decision.meta, { download });
};

// GET /api/files/access?url=/uploads/...  (&download=1 → served as an attachment)
exports.getFileAccess = async (req, res) => {
  try {
    const { url } = req.query;
    if (typeof url !== "string" || !url) {
      return sendError(res, "A file url is required", 400);
    }

    const result = await resolveFileLink(req, url, req.query.download === "1");
    if (result.invalid) return sendError(res, "Invalid file url", 400);
    if (result.denied) return sendError(res, "File not found", 404);

    return sendSuccess(res, "File link generated", {
      url: result.url,
      expiresAt: result.expiresAt,
    });
  } catch (err) {
    console.error("Error generating file link:", err?.message || err);
    return sendError(res, "Failed to generate file link", 500);
  }
};

// POST /api/files/access/batch { urls: [], download?: true } → { results: { [url]: {url, expiresAt} | null } }
exports.getFileAccessBatch = async (req, res) => {
  try {
    const { urls } = req.body || {};
    if (!Array.isArray(urls) || !urls.length) {
      return sendError(res, "urls must be a non-empty array", 400);
    }
    if (urls.length > MAX_BATCH) {
      return sendError(res, `At most ${MAX_BATCH} urls per request`, 400);
    }
    if (urls.some((u) => typeof u !== "string")) {
      return sendError(res, "Each url must be a string", 400);
    }

    const download = req.body.download === true;
    const unique = [...new Set(urls)];
    const results = {};

    for (let i = 0; i < unique.length; i += BATCH_CONCURRENCY) {
      const chunk = unique.slice(i, i + BATCH_CONCURRENCY);
      const links = await Promise.all(
        chunk.map((u) => resolveFileLink(req, u, download).catch(() => ({ invalid: true }))),
      );
      chunk.forEach((u, j) => {
        const link = links[j];
        results[u] =
          link.invalid || link.denied
            ? null
            : { url: link.url, expiresAt: link.expiresAt };
      });
    }

    return sendSuccess(res, "File links generated", { results });
  } catch (err) {
    console.error("Error generating file links:", err?.message || err);
    return sendError(res, "Failed to generate file links", 500);
  }
};

// GET /api/files/raw?k=&e=&s=[&d=1]  (no Bearer — the signature is the credential)
exports.serveSignedFile = (req, res) => {
  const { k, e, s } = req.query;
  const download = req.query.d === "1";
  const check = verifyLocalSignature(k, e, s, Date.now(), download);
  if (!check.ok) return sendError(res, "File not found", 404);

  const filePath = localPathFor(check.key);
  if (!filePath || !fs.existsSync(filePath)) {
    return sendError(res, "File not found", 404);
  }

  setSignedFileHeaders(res, check.key, { download });
  // sendFile handles Range / HEAD; our Content-Type and Cache-Control stay
  return res.sendFile(
    filePath,
    { dotfiles: "deny", cacheControl: false, lastModified: true },
    (err) => {
      if (err && !res.headersSent) sendError(res, "File not found", 404);
    },
  );
};
