const express = require("express");
const { protect } = require("../../middleware/authMiddleware");
const { createUserLimiter } = require("../../middleware/userRateLimiter");
const {
  getFileAccess,
  getFileAccessBatch,
  serveSignedFile,
} = require("../../controllers/fileAccess/fileAccessController");

const router = express.Router();

// Generous: screens open many files (galleries, lists)
const accessLimiter = createUserLimiter({
  windowMs: 60 * 1000,
  max: 600,
  message: "Too many file requests. Please try again shortly.",
});
const batchLimiter = createUserLimiter({
  windowMs: 60 * 1000,
  max: 120,
  message: "Too many file requests. Please try again shortly.",
});

router.get("/access", protect, accessLimiter, getFileAccess);
router.post("/access/batch", protect, batchLimiter, getFileAccessBatch);

// Signed local link — opened by <img> / <video> / new tabs, so no Bearer
router.get("/raw", serveSignedFile);

module.exports = router;
