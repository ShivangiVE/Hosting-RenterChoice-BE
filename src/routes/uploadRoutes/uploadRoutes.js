const express = require("express");
const router = express.Router();
const multer = require("multer");
const path = require("path");
const { protect } = require("../../middleware/authMiddleware");
const { uniquePrefix } = require("../../utils/storedFileName");
const { TEMP_DIR, tempUploader } = require("../../utils/uploadTemp");
const {
  uploadFormFile,
} = require("../../controllers/uploadsController/uploadsController");

// Multer storage for form files
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, TEMP_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${uniquePrefix()}-${file.fieldname}${ext}`);
  },
});

const upload = tempUploader(multer({ storage }));

// POST /api/forms/upload-file
router.post("/upload-file", protect, upload.single("file"), uploadFormFile);

module.exports = router;
