const fs = require("fs");
const path = require("path");
const { PassThrough } = require("stream");

let S3, presign, s3;
const isS3 = process.env.USE_S3 === "true";
const BUCKET = process.env.AWS_S3_BUCKET;
const ttl = Number(process.env.S3_SIGNED_URL_EXPIRES || 300);
const SIGNED_TTL = Number.isFinite(ttl) && ttl > 0 ? ttl : 300;

// S3 (AWS SDK v3) — loaded only when USE_S3=true. Missing packages or env
// stop startup with a clear error instead of silently falling back to local.
if (isS3) {
  try {
    S3 = require("@aws-sdk/client-s3");
    ({ getSignedUrl: presign } = require("@aws-sdk/s3-request-presigner"));
  } catch (err) {
    throw new Error(
      "USE_S3=true but @aws-sdk/client-s3 and @aws-sdk/s3-request-presigner are not installed",
    );
  }

  const missing = [
    "AWS_REGION",
    "AWS_S3_BUCKET",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
  ].filter((name) => !process.env[name]);
  if (missing.length) {
    throw new Error(`USE_S3=true but missing env: ${missing.join(", ")}`);
  }

  s3 = new S3.S3Client({
    region: process.env.AWS_REGION,
    endpoint: process.env.S3_ENDPOINT || undefined, // e.g. MinIO for local testing
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
  });
}

// Provider name only — never credentials
console.log(`Storage provider: ${isS3 ? "s3" : "local"}`);

// "/uploads/a/b.pdf" -> "uploads/a/b.pdf"; also accepts a legacy full S3 URL
const toKey = (fileUrl) =>
  fileUrl.includes(".amazonaws.com/")
    ? fileUrl.split(".amazonaws.com/")[1]
    : fileUrl.replace(/^\/+/, "");

// Short-lived signed GET URL — the bucket stays private (no public-read)
const signedGetUrl = (key) =>
  presign(s3, new S3.GetObjectCommand({ Bucket: BUCKET, Key: key }), {
    expiresIn: SIGNED_TTL,
  });

/**
 * S3 only: signed GET URL with response header overrides
 * (Content-Type / Content-Disposition / Cache-Control). Used by fileAccess.
 */
const presignGetWithHeaders = (key, { contentType, disposition, cacheControl } = {}) =>
  presign(
    s3,
    new S3.GetObjectCommand({
      Bucket: BUCKET,
      Key: key,
      ...(contentType && { ResponseContentType: contentType }),
      ...(disposition && { ResponseContentDisposition: disposition }),
      ...(cacheControl && { ResponseCacheControl: cacheControl }),
    }),
    { expiresIn: SIGNED_TTL },
  );

/**
 * Upload file to S3 or keep locally
 * @param {object} file - Multer file object
 * @param {string} targetFolder - Folder path in S3 or local directory (e.g. 'uploads/advertising/images')
 * @returns {string} - The file URL (S3 URL or local path)
 */
const uploadFile = async (file, targetFolder = "uploads") => {
  try {
    if (isS3 && s3) {
      const s3Key = `${targetFolder}/${file.filename}`;

      await s3.send(
        new S3.PutObjectCommand({
          Bucket: BUCKET,
          Key: s3Key,
          Body: fs.createReadStream(file.path),
          ContentLength: file.size,
          ContentType: file.mimetype,
        }),
      );

      // After successful upload, delete local temp file
      fs.unlinkSync(file.path);

      console.log(" Uploaded to S3:", s3Key);
      // Same "/uploads/..." path as local mode, so DB references never change
      return `/${s3Key}`;
    } else {
      // Local path handling
      return `/${targetFolder}/${file.filename}`;
    }
  } catch (err) {
    console.error(" Error uploading file:", err);
    throw err;
  }
};

/**
 * Get full file path (for local storage)
 */
const getLocalPath = (relativePath) => {
  const cleanPath = relativePath.startsWith("/")
    ? relativePath.substring(1)
    : relativePath;
  return path.join(process.cwd(), cleanPath);
};

/**
 * Delete a file (works for local or S3)
 */
const deleteFile = async (fileUrl) => {
  if (!fileUrl) return;

  try {
    if (isS3 && s3) {
      const s3Key = toKey(fileUrl);
      if (!s3Key) throw new Error("Invalid S3 key in fileUrl");

      await s3.send(
        new S3.DeleteObjectCommand({
          Bucket: BUCKET,
          Key: s3Key,
        }),
      );

      console.log("Deleted from S3:", s3Key);
    } else {
      const filePath = getLocalPath(fileUrl);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        console.log("Deleted local file:", filePath);
      } else {
        console.warn("File not found for deletion:", filePath);
      }
    }
  } catch (err) {
    console.error("Error deleting file:", err);
  }
};

/**
 * Check if file exists (local only)
 */
const fileExists = (fileUrl) => {
  if (isS3) return true; // Assume exists, S3 handles persistence
  const filePath = getLocalPath(fileUrl);
  return fs.existsSync(filePath);
};

/**
 * Get file stream (for downloads)
 */
const getFileStream = (fileUrl) => {
  if (isS3 && s3) {
    // Stays synchronous for callers: return a stream now, fill it when S3 answers
    const out = new PassThrough();

    // Emit "error" only if the caller listens — an unhandled "error" event
    // would crash the process (e.g. a missing key on a download)
    const fail = (err) => {
      console.error("S3 stream error:", err?.name || err);
      if (out.listenerCount("error") > 0) out.destroy(err);
      else out.end();
    };

    s3.send(
      new S3.GetObjectCommand({
        Bucket: BUCKET,
        Key: toKey(fileUrl),
      }),
    )
      .then(({ Body }) => {
        Body.on("error", fail);
        // Client went away — stop reading from S3
        out.on("close", () => Body.destroy?.());
        Body.pipe(out);
      })
      .catch(fail);

    return out;
  } else {
    const filePath = getLocalPath(fileUrl);
    return fs.createReadStream(filePath);
  }
};

/**
 * Get a viewable URL for a stored file.
 * - S3: returns a short-lived signed URL (bucket can stay private)
 * - Local: returns an absolute URL the browser can open directly
 */
const getFileViewUrl = async (fileUrl) => {
  if (!fileUrl) return null;

  if (isS3 && s3) {
    const s3Key = toKey(fileUrl);

    if (!s3Key) {
      throw new Error("Invalid S3 key in fileUrl");
    }

    return signedGetUrl(s3Key);
  }

  const serverPublicUrl = process.env.SERVER_PUBLIC_URL;

  if (!serverPublicUrl) {
    throw new Error("SERVER_PUBLIC_URL environment variable is not configured");
  }

  const normalizedBaseUrl = serverPublicUrl.replace(/\/+$/, "");
  const normalizedFileUrl = fileUrl.startsWith("/") ? fileUrl : `/${fileUrl}`;

  return `${normalizedBaseUrl}${normalizedFileUrl}`;
};

/**
 * S3 mode only: fallback for /uploads/* mounted AFTER express.static.
 * Files not found on local disk are redirected to a short-lived signed URL,
 * so existing "/uploads/..." links keep working with a private bucket.
 * null when USE_S3 is off.
 */
const s3UploadsRedirect = isS3
  ? async (req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();

      let relative;
      try {
        relative = decodeURIComponent(req.path).replace(/^\/+/, "");
      } catch {
        return next(); // malformed URL — let it 404
      }
      if (!relative || relative.split(/[\\/]/).includes("..")) return next();

      try {
        const url = await signedGetUrl(`uploads/${relative}`);
        res.set("Cache-Control", "private, no-store");
        return res.redirect(302, url);
      } catch (err) {
        return next(err);
      }
    }
  : null;

module.exports = {
  uploadFile,
  deleteFile,
  fileExists,
  getFileStream,
  getFileViewUrl,
  s3UploadsRedirect,
  // fileAccess (signed links)
  isS3,
  SIGNED_TTL,
  presignGetWithHeaders,
};
