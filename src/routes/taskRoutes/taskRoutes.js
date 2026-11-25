const express = require("express");
const router = express.Router();

const {
  getTasks,
  updateTask,
  deleteTask,
  createTask,
  getNextTaskNumber,
  closeTask,
  bulkCloseTasks,
  bulkDeleteTasks,
  getTaskDetails,
  getTasksByTags,
  getMyTasks,
  reopenTask,
  getAssignedToMe,
} = require("../../controllers/taskController/taskController");
const { protect, authorize } = require("../../middleware/authMiddleware");
const { taskUpload } = require("../../middleware/repairUpload");
const {
  TEAM_ROLES,
  ALLOWED_INTERNAL_ROLES,
} = require("../../constants/roles");

const ALLOWED_ROLES = ["Admin", "OfficeAdmin", ...TEAM_ROLES];

// Create Task
router.post(
  "/create",
  protect,
  authorize(...ALLOWED_ROLES),
  taskUpload.array("attachments"),
  createTask,
);

// Get tasks with filters + pagination
router.get("/", protect, authorize(...ALLOWED_ROLES), getTasks);

// GET Tasks by Tags (Portfolio/Building)
router.get("/by-tags", protect, authorize(...ALLOWED_ROLES), getTasksByTags);

// Task and Todos Combine
router.get("/my-tasks", protect, authorize(...ALLOWED_ROLES), getMyTasks);

// Settings → My Tasks: tasks + to-dos assigned to the logged-in user.
// Internal roles incl. Brokerage staff (their Settings shows My Tasks too);
// the handler is always self-scoped
router.get(
  "/assigned-to-me",
  protect,
  authorize(...ALLOWED_INTERNAL_ROLES),
  getAssignedToMe,
);

// Get Task Details by ID
router.get("/:id", protect, authorize(...ALLOWED_ROLES), getTaskDetails);

// Update Task
router.put(
  "/:id",
  protect,
  authorize(...ALLOWED_ROLES),
  taskUpload.array("attachments"),
  updateTask,
);

// Close Task
router.put("/:id/close", protect, authorize(...ALLOWED_ROLES), closeTask);

// Bulk Close Tasks
router.post(
  "/bulk-close",
  protect,
  authorize(...ALLOWED_ROLES),
  bulkCloseTasks,
);

// ReOpen Task
router.put("/:id/reopen", protect, authorize(...ALLOWED_ROLES), reopenTask);

// Delete Task
router.delete("/:id", protect, authorize(...ALLOWED_ROLES), deleteTask);

// Bulk Delete Tasks
router.post(
  "/bulk-delete",
  protect,
  authorize(...ALLOWED_ROLES),
  bulkDeleteTasks,
);

// ========================= Counter =========================
router.get(
  "/counter/:type",
  protect,
  authorize(...ALLOWED_ROLES),
  getNextTaskNumber,
);

module.exports = router;
