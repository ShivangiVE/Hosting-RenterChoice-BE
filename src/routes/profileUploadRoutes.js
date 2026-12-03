const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/authMiddleware");
const upload = require("../middleware/profileUpload");
const User = require("../models/User");
const { uploadFile, deleteFile } = require("../utils/storageService");

router.post("/profile", protect, upload.single("profileImage"), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: "No file uploaded" });
  }

  try {
    const previous = await User.findById(req.user._id)
      .select("profileImage")
      .lean();

    // Store in the same folder multer saved to (local or S3)
    const profileImage = await uploadFile(req.file, "uploads/avatars", {
      uploadedBy: req.user._id,
      actorId: req.impersonatedBy || req.user._id,
    });

    // Update the current logged-in user's profileImage in the DB
    const updatedUser = await User.findByIdAndUpdate(
      req.user._id, // from protect middleware
      { profileImage },
      { new: true } // return the updated doc
    );

    // Remove the replaced image only after the DB points at the new one
    if (previous?.profileImage && previous.profileImage !== profileImage) {
      await deleteFile(previous.profileImage);
    }

    res.status(200).json({
      message: "Profile image uploaded",
      filePath: updatedUser.profileImage,
      user: updatedUser,
    });
  } catch (error) {
    console.error("Error updating profile image:", error);
    res.status(500).json({ message: "Server error" });
  }
});


module.exports = router;
