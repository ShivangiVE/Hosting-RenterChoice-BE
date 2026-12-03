const fs = require("fs");
const { sendSuccess, sendError } = require("../../utils/response");
const { isEnforced } = require("../../config/featureFlags");
const { scanGate, sendScanBlock } = require("../../utils/malwareScan");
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
 * One URL → { url, expiresAt } | { invalid: true } | { denied: true } |
 * { scan } (virus-scan gate not ok; never told to a caller without access).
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

  const gate = await scanGate(key);
  if (!gate.ok) return decision.allowed ? { scan: gate } : { denied: true };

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
    if (result.scan) return sendScanBlock(res, result.scan);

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
    const scan = {}; // url → scan state, only for files the caller may access

    for (let i = 0; i < unique.length; i += BATCH_CONCURRENCY) {
      const chunk = unique.slice(i, i + BATCH_CONCURRENCY);
      const links = await Promise.all(
        chunk.map((u) => resolveFileLink(req, u, download).catch(() => ({ invalid: true }))),
      );
      chunk.forEach((u, j) => {
        const link = links[j];
        results[u] =
          link.invalid || link.denied || link.scan
            ? null
            : { url: link.url, expiresAt: link.expiresAt };
        if (link.scan?.pending) {
          scan[u] = { status: "pending", retryAfter: link.scan.retryAfter };
        } else if (link.scan?.blocked) {
          scan[u] = { status: "blocked", reason: link.scan.reason };
        }
      });
    }

    return sendSuccess(res, "File links generated", {
      results,
      ...(Object.keys(scan).length && { scan }),
    });
  } catch (err) {
    console.error("Error generating file links:", err?.message || err);
    return sendError(res, "Failed to generate file links", 500);
  }
};

// GET /api/files/raw?k=&e=&s=[&d=1]  (no Bearer — the signature is the credential)
exports.serveSignedFile = async (req, res) => {
  const { k, e, s } = req.query;
  const download = req.query.d === "1";
  const check = verifyLocalSignature(k, e, s, Date.now(), download);
  if (!check.ok) return sendError(res, "File not found", 404);

  const gate = await scanGate(check.key);
  if (!gate.ok) return sendScanBlock(res, gate);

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
