
const multer = require("multer");
const path = require("path");
const { TEMP_DIR, tempUploader } = require("../utils/uploadTemp");
const { ATTACHMENT_MESSAGES } = require("../utils/repairAttachments");
const { isAllowedAdvertisingFile } = require("../utils/advertisingMedia");

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, TEMP_DIR);
  },
  filename: function (req, file, cb) {
    const uniqueName =
      Date.now() +
      "-" +
      Math.round(Math.random() * 1e9) +
      path.extname(file.originalname);
    cb(null, uniqueName);
  },
});

const fileFilter = (req, file, cb) => {
  const allowedTypes = [
    // Images
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/gif",
    "image/webp",
    // Videos
    "video/mp4",
    "video/webm",
    "video/quicktime",
  ];

  if (allowedTypes.includes(file.mimetype) && isAllowedAdvertisingFile(file)) {
    cb(null, true);
  } else {
    cb(
      // Same 400 as the WO / SA attachment uploads (errorHandler)
      Object.assign(new Error(ATTACHMENT_MESSAGES.INVALID_TYPE), {
        code: "INVALID_FILE_TYPE",
        repairAttachments: true,
      }),
      false
    );
  }
};

const advertisingUpload = multer({
  storage: storage,
  fileFilter: fileFilter,
  limits: {
    fileSize: 100 * 1024 * 1024, // 100MB max per file
    files: 10, // Maximum 10 files per upload
  },
});

module.exports = tempUploader(advertisingUpload);
