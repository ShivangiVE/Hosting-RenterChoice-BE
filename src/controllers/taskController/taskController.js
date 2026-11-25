const mongoose = require("mongoose");
const Task = require("../../models/tasks/Task");
const User = require("../../models/User");
const Category = require("../../models/repairCategories");
const { sendSuccess, sendError } = require("../../utils/response");
const Counter = require("../../utils/Counter");
const { uploadFile, deleteFile } = require("../../utils/storageService");
const Todo = require("../../models/tasks/Todo");
const { createNotification } = require("../../services/notificationService");
const { getIO } = require("../../../socket");
const {
  getTaskScope,
  withTeamScope,
  ensureTaskInScope,
} = require("../../utils/taskScope");
const AuditService = require("../../services/auditService");
const {
  diffFields,
  TASK_AUDIT_FIELDS,
} = require("../../services/audit/diffFields");

// Fields the edit modals send (EditTaskModal / MyTasks / by-tags pages);
// status, createdBy, completedAt, closingComments and reopen* only change
// through their own endpoints
const TASK_EDITABLE_FIELDS = [
  "category",
  "description",
  "tags",
  "assignedTo",
  "dueDate",
  "taskColor",
];
// Only well-formed building / portfolio tags are stored; anything else
// (e.g. "building:undefined") is silently dropped
const TAG_PATTERN = /^(building|portfolio):[0-9a-fA-F]{24}$/;
const cleanTags = (tags) => {
  if (tags === undefined || tags === null) return tags;
  const list = Array.isArray(tags) ? tags : [tags];
  return list.filter((t) => typeof t === "string" && TAG_PATTERN.test(t));
};

const pickFields = (src, keys) =>
  keys.reduce(
    (out, key) => (src[key] !== undefined ? { ...out, [key]: src[key] } : out),
    {},
  );

// Audit (fire-and-forget — never awaited, never fails the request).
// No building/portfolio hints: task rows stay off those feeds.
const taskLabel = (task) => task?.taskNumber || "Task";
const taskAuditEntry = (req, task, action, actionDetails, changes = []) => ({
  entityType: "task",
  entityId: task._id,
  action,
  actionDetails,
  changes,
  performedBy: req.user._id,
  ipAddress: req.ip,
  userAgent: req.get("User-Agent"),
});
const auditTask = (...args) =>
  AuditService.logActivity(taskAuditEntry(...args)).catch(() => {});

// Increment counter
const getNextSequence = async (sequenceName) => {
  const counter = await Counter.findByIdAndUpdate(
    sequenceName,
    { $inc: { sequence_value: 1 } },
    { new: true, upsert: true },
  );
  return counter.sequence_value;
};

// Peek counter (no increment)
const peekNextSequence = async (sequenceName) => {
  const counter = await Counter.findById(sequenceName);
  return counter ? counter.sequence_value + 1 : 1;
};

const formatSequence = (prefix, number) => {
  return `${prefix} #${number.toString().padStart(4, "0")}`;
};

// ------------------ Peek Task Number ------------------
exports.getNextTaskNumber = async (req, res) => {
  try {
    const nextNumber = await peekNextSequence("task");
    return sendSuccess(res, "Next task number fetched successfully", {
      nextNumber: formatSequence("TASK", nextNumber),
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch task counter", 500);
  }
};

// CREATE Task
exports.createTask = async (req, res) => {
  try {
    const { category, description, tags, assignedTo, dueDate, taskColor } =
      req.body;

    // Empty or malformed IDs → clear 400 instead of a Mongoose CastError (500)
    if (!mongoose.isValidObjectId(category)) {
      return sendError(res, "Please select a category.", 400);
    }
    if (!mongoose.isValidObjectId(assignedTo)) {
      return sendError(res, "Please select who this task is assigned to.", 400);
    }

    // Validate category
    const categoryDoc = await Category.findOne({ _id: category, type: "task" });
    if (!categoryDoc) {
      return sendError(res, "Invalid category. Must be a task category.", 400);
    }

    // Validate assigned user
    const assignedUser = await User.findById(assignedTo);
    if (!assignedUser) {
      return sendError(res, "Invalid assigned user. User not found.", 400);
    }

    const task = new Task({
      taskNumber: "PENDING",
      category,
      description,
      tags: cleanTags(tags),
      assignedTo,
      dueDate: dueDate || undefined,
      taskColor: taskColor || undefined,
      status: "In Progress",
      createdBy: req.user._id,
    });

    try {
      await task.validate();
    } catch (validationErr) {
      // e.g. missing due date → 400, and the counter is NOT incremented
      const firstError = Object.values(validationErr.errors || {})[0];
      return sendError(
        res,
        firstError?.message || "Please fill in all required fields.",
        400,
      );
    }

    // Valid → now safe to upload files
    const attachments = [];
    if (req.files?.length) {
      for (const file of req.files) {
        const fileUrl = await uploadFile(file, "uploads/Repair/tasks");
        attachments.push({
          fileName: file.originalname,
          fileUrl,
          fileType: file.mimetype.startsWith("image")
            ? "image"
            : file.mimetype.startsWith("video")
              ? "video"
              : "document",
        });
      }
    }
    task.attachments = attachments;

  
    const sequence = await getNextSequence("task");
    task.taskNumber = formatSequence("TASK", sequence);

    await task.save();
    auditTask(req, task, "created", `${taskLabel(task)} created`);

    sendSuccess(res, "Task created successfully", { task }, 201);

    // Notify Inspection Clerk
    if (assignedTo) {
      try {
        const clerk = await User.findById(assignedTo).select("role");

        if (clerk?.role === "InspectionClerk") {
          await createNotification({
            user: assignedTo,
            actorId: req.user._id,
            role: "InspectionClerk",
            type: "TASK_ASSIGNED_CLERK",
            title: "New Task Assigned",
            message: `Task ${task.taskNumber} has been assigned to you.`,
            entityType: "Task",
            entityId: task._id,
          });

          getIO().to(`user:${assignedTo}`).emit("clerk:new-task", {
            taskId: task._id,
          });
        }
      } catch (err) {
        console.error("Task notification failed:", err);
      }
    }
  } catch (err) {
    return sendError(res, err.message || "Failed to create task", 500);
  }
};

// GET All Tasks
exports.getTasks = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    // Team scope is ANDed at query time, so ?user / myView stay inside it
    const teamScope = await getTaskScope(req.user);

    let filter = {};

    const {
      category,
      user,
      assignedTo,
      tags,
      taskColor,
      dueDate,
      status,
      myView,
    } = req.query;

    if (category) filter.category = category;
    if (assignedTo) filter.assignedTo = assignedTo;
    if (taskColor) filter.taskColor = taskColor;
    if (tags) filter.tags = { $in: tags.split(",") };
    if (dueDate) {
      const start = new Date(dueDate);
      start.setHours(0, 0, 0, 0);

      const end = new Date(dueDate);
      end.setHours(23, 59, 59, 999);

      filter.dueDate = { $gte: start, $lte: end };
    }

    if (status) filter.status = status;

    // filter for tasks assigned to OR created by the user
    // if (user) {
    //   filter.$or = [{ assignedTo: user }, { createdBy: user }];
    // }

    // filter for tasks assigned to OR created by the user
    if (myView === "true") {
      filter.$or = [{ assignedTo: req.user._id }, { createdBy: req.user._id }];
    }

    // If ?user=<id> passed → show tasks assigned to OR created by that user
    else if (user) {
      filter.$or = [{ assignedTo: user }, { createdBy: user }];
    }

    filter = withTeamScope(filter, teamScope);

    const [tasks, total] = await Promise.all([
      Task.find(filter)
        .populate("category", "name")
        .populate("assignedTo", "preferredName email")
        .populate("createdBy", "preferredName email")
        .skip(skip)
        .limit(limit)
        .sort({ createdAt: -1 }),
      Task.countDocuments(filter),
    ]);

    // Map tasks to include fallback if user missing
    const mappedTasks = tasks.map((task) => ({
      ...task.toObject(),
      assignedTo: task.assignedTo ? task.assignedTo : { name: "" },
      createdBy: task.createdBy ? task.createdBy : { name: "" },
      category: task.category ? task.category : { name: "" },
    }));

    return sendSuccess(res, "Tasks fetched successfully", {
      tasks: mappedTasks,
      total,
      page,
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch tasks", 500);
  }
};

// GET Tasks by Tags (Portfolio/Building)
exports.getTasksByTags = async (req, res) => {
  try {
    const { tags, tagType, assignedTo, user } = req.query;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    if (!tags || !tagType) {
      return sendError(res, "Both tags and tagType are required", 400);
    }

    // Convert single tag to array if needed
    const tagArray = Array.isArray(tags) ? tags : [tags];

    // Prefix each tag with tagType
    const prefixedTags = tagArray.map((tag) => `${tagType}:${tag}`);

    let filter = {
      tags: { $in: prefixedTags },
    };

    // Add assignedTo filter
    if (assignedTo) {
      filter.assignedTo = assignedTo;
    }

    // Add user filter (tasks assigned to OR created by the user)
    if (user) {
      filter.$or = [{ assignedTo: user }, { createdBy: user }];
    }

    if (req.query.status) {
      filter.status = req.query.status;
    }

    // Team scope (Admin unscoped)
    filter = withTeamScope(filter, await getTaskScope(req.user));

    const [tasks, total] = await Promise.all([
      Task.find(filter)
        .populate("category", "name")
        .populate("assignedTo", "preferredName email")
        .populate("createdBy", "preferredName email")
        .skip(skip)
        .limit(limit)
        .sort({ createdAt: -1 }),
      Task.countDocuments(filter),
    ]);

    const mappedTasks = tasks.map((task) => ({
      ...task.toObject(),
      assignedTo: task.assignedTo || { preferredName: "", email: "" },
      createdBy: task.createdBy || { preferredName: "", email: "" },
      category: task.category || { name: "" },
    }));

    return sendSuccess(res, "Tasks fetched successfully", {
      tasks: mappedTasks,
      total,
      page,
      pages: Math.ceil(total / limit),
      filterInfo: {
        tagType,
        matchedTags: prefixedTags,
      },
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch tasks by tags", 500);
  }
};

// GET Task Details by ID
exports.getTaskDetails = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureTaskInScope(req, res, id))) return;

    const task = await Task.findById(id)
      .populate("category", "name")
      .populate("assignedTo", "preferredName email")
      .populate("createdBy", "preferredName email");

    if (!task) return sendError(res, "Task not found", 404);

    // Map to include fallbacks
    const mappedTask = {
      ...task.toObject(),
      assignedTo: task.assignedTo
        ? task.assignedTo
        : { preferredName: "", email: "" },
      createdBy: task.createdBy
        ? task.createdBy
        : { preferredName: "", email: "" },
      category: task.category ? task.category : { name: "" },
    };

    return sendSuccess(res, "Task details fetched successfully", {
      task: mappedTask,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch task details", 500);
  }
};

// UPDATE Task
exports.updateTask = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureTaskInScope(req, res, id))) return;

    // Whitelist: only the editable fields (+ the attachments keep-list)
    const updateData = pickFields(req.body, [
      ...TASK_EDITABLE_FIELDS,
      "existingAttachments",
    ]);
    if (updateData.tags !== undefined) {
      updateData.tags = cleanTags(updateData.tags);
    }

    // Empty select → "" → keep the current value instead of crashing.
    if (updateData.assignedTo === "") delete updateData.assignedTo;
    if (updateData.category === "") delete updateData.category;
    if (
      updateData.assignedTo &&
      !mongoose.isValidObjectId(updateData.assignedTo)
    ) {
      return sendError(res, "Invalid assigned user.", 400);
    }
    if (updateData.category && !mongoose.isValidObjectId(updateData.category)) {
      return sendError(res, "Invalid category.", 400);
    }

    // Handle category validation
    if (updateData.category) {
      const categoryDoc = await Category.findOne({
        _id: updateData.category,
        type: "task",
      });
      if (!categoryDoc) {
        return sendError(
          res,
          "Invalid category. Must be a task category.",
          400,
        );
      }
    }

    // Handle assigned user validation
    if (updateData.assignedTo) {
      const assignedUser = await User.findById(updateData.assignedTo);
      if (!assignedUser) {
        return sendError(res, "Invalid assigned user. User not found.", 400);
      }
    }

    // Get existing task to preserve attachments
    const existingTask = await Task.findById(id);
    if (!existingTask) {
      return sendError(res, "Task not found", 404);
    }

    // Handle file attachments
    let attachments = [];

    // Handle existing attachments - only keep those specified
    if (
      updateData.existingAttachments &&
      Array.isArray(updateData.existingAttachments)
    ) {
      // Filter existing attachments to keep only those in existingAttachments array
      attachments = existingTask.attachments.filter((att) =>
        updateData.existingAttachments.includes(att.fileUrl),
      );
    }

    // Add new uploaded files
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        const fileUrl = await uploadFile(file, "uploads/Repair/tasks");
        attachments.push({
          fileName: file.originalname,
          fileUrl,
          fileType: file.mimetype.startsWith("image")
            ? "image"
            : file.mimetype.startsWith("video")
              ? "video"
              : "document",
        });
      }
    }

    const removed = existingTask.attachments.filter(
      (att) => !attachments.some((a) => a.fileUrl === att.fileUrl),
    );
    for (const r of removed) {
      await deleteFile(r.fileUrl);
    }

    // Update the attachments
    updateData.attachments = attachments;

    // Remove existingAttachments from updateData as it's not a schema field
    delete updateData.existingAttachments;

    const task = await Task.findByIdAndUpdate(id, updateData, { new: true })
      .populate("category", "name")
      .populate("assignedTo", "preferredName email")
      .populate("createdBy", "preferredName email");

    // Audit: only fields that actually changed; reassignment → "assigned"
    if (task) {
      const changes = diffFields(existingTask, task, TASK_AUDIT_FIELDS);
      if (changes.length) {
        const reassigned = changes.some((c) => c.field === "assignedTo");
        auditTask(
          req,
          task,
          reassigned ? "assigned" : "updated",
          `${taskLabel(task)} ${reassigned ? "reassigned" : "updated"}`,
          changes,
        );
      }
    }

    sendSuccess(res, "Task updated successfully", { task });

    const newAssignee = updateData.assignedTo;
    if (
      newAssignee &&
      String(newAssignee) !== String(existingTask.assignedTo)
    ) {
      try {
        const clerk = await User.findById(newAssignee).select("role");

        if (clerk?.role === "InspectionClerk") {
          await createNotification({
            user: newAssignee,
            actorId: req.user._id,
            role: "InspectionClerk",
            type: "TASK_ASSIGNED_CLERK",
            title: "Task Assigned to You",
            message: `Task ${task.taskNumber} has been assigned to you.`,
            entityType: "Task",
            entityId: task._id,
          });

          getIO().to(`user:${newAssignee}`).emit("clerk:new-task", {
            taskId: task._id,
          });
        }
      } catch (err) {
        console.error("Task reassignment notification failed:", err);
      }
    }
  } catch (err) {
    console.error("Update task error:", err);
    return sendError(res, err.message || "Failed to update task", 500);
  }
};

// CLOSE Task
exports.closeTask = async (req, res) => {
  try {
    const { id } = req.params;
    const { closingComments } = req.body;

    if (!(await ensureTaskInScope(req, res, id))) return;

    const task = await Task.findById(id);
    if (!task) return sendError(res, "Task not found", 404);

    // Ensure only creator or assigned user can close
    if (
      task.createdBy.toString() !== req.user._id.toString() &&
      task.assignedTo.toString() !== req.user._id.toString()
    ) {
      return sendError(res, "You are not authorized to close this task", 403);
    }

    // Check if already closed
    if (task.status === "Completed") {
      return sendError(res, "Task is already closed", 400);
    }

    const before = {
      status: task.status,
      closingComments: task.closingComments,
    };
    task.status = "Completed";
    task.completedAt = new Date();
    if (closingComments) task.closingComments = closingComments;
    await task.save();
    // closingComments is text-only in the diff ("changed", never the text)
    auditTask(
      req,
      task,
      "completed",
      `${taskLabel(task)} closed`,
      diffFields(before, task, ["status", "closingComments"]),
    );

    return sendSuccess(res, "Task closed successfully", { task });
  } catch (err) {
    return sendError(res, err.message || "Failed to close task", 500);
  }
};

// BULK CLOSE Tasks
exports.bulkCloseTasks = async (req, res) => {
  try {
    const { taskIds } = req.body;

    if (!taskIds || !Array.isArray(taskIds) || !taskIds.length) {
      return sendError(res, "No tasks selected for bulk close", 400);
    }

    // Team scope: out-of-scope ids are skipped (Admin unscoped)
    const tasks = await Task.find(
      withTeamScope({ _id: { $in: taskIds } }, await getTaskScope(req.user)),
    );
    const results = [];
    const auditEntries = [];

    for (const task of tasks) {
      if (
        task.createdBy.toString() !== req.user._id.toString() &&
        task.assignedTo.toString() !== req.user._id.toString()
      ) {
        results.push({
          taskId: task._id,
          status: "failed",
          message: "Not authorized to close",
        });
        continue;
      }

      if (task.status === "Completed") {
        results.push({
          taskId: task._id,
          status: "failed",
          message: "Task already closed",
        });
        continue;
      }

      const before = {
        status: task.status,
        closingComments: task.closingComments,
      };
      task.status = "Completed";
      task.completedAt = new Date();
      task.closingComments =
        "Note: To add comments, please close tasks individually.";
      await task.save();
      auditEntries.push(
        taskAuditEntry(
          req,
          task,
          "completed",
          `${taskLabel(task)} closed (bulk)`,
          diffFields(before, task, ["status", "closingComments"]),
        ),
      );

      results.push({
        taskId: task._id,
        status: "success",
        message: "Task closed successfully",
      });
    }
    // One batched write, only for tasks actually closed
    AuditService.logMany(auditEntries).catch(() => {});

    return sendSuccess(res, "Bulk close operation completed", { results });
  } catch (err) {
    return sendError(res, err.message || "Failed to bulk close tasks", 500);
  }
};

// ReOpen task
exports.reopenTask = async (req, res) => {
  try {
    const { id } = req.params;
    const { comments } = req.body;

    if (!(await ensureTaskInScope(req, res, id))) return;

    const task = await Task.findById(id);
    if (!task) return sendError(res, "Task not found", 404);

    if (task.status !== "Completed") {
      return sendError(res, "Only completed tasks can be reopened", 400);
    }

    const before = {
      status: task.status,
      reopenComments: task.reopenComments,
    };
    task.status = "In Progress";
    task.completedAt = null;
    task.closingComments = null;

    task.reopenComments = comments || "";
    task.reopenedAt = new Date();
    task.reopenedBy = req.user._id;

    await task.save();
    // reopenComments is text-only in the diff ("changed", never the text)
    auditTask(
      req,
      task,
      "reopened",
      `${taskLabel(task)} reopened`,
      diffFields(before, task, ["status", "reopenComments"]),
    );

    return sendSuccess(res, "Task reopened successfully", { task });
  } catch (err) {
    return sendError(res, err.message, 500);
  }
};

// DELETE Task
exports.deleteTask = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureTaskInScope(req, res, id))) return;

    // Find the task first
    const task = await Task.findById(id);
    if (!task) return sendError(res, "Task not found", 404);

    // Check if the logged-in user is the creator
    if (task.createdBy.toString() !== req.user._id.toString()) {
      return sendError(res, "You are not authorized to delete this task", 403);
    }

    // Delete task

    for (const att of task.attachments) {
      await deleteFile(att.fileUrl);
    }

    await Task.findByIdAndDelete(id);
    auditTask(req, task, "deleted", `${taskLabel(task)} deleted`);
    return sendSuccess(res, "Task deleted successfully");
  } catch (err) {
    return sendError(res, err.message || "Failed to delete task", 500);
  }
};

// BULK DELETE Tasks
exports.bulkDeleteTasks = async (req, res) => {
  try {
    const { taskIds } = req.body;
    if (!taskIds || !Array.isArray(taskIds) || !taskIds.length) {
      return sendError(res, "No tasks selected for bulk delete", 400);
    }

    // Team scope: out-of-scope ids are skipped (Admin unscoped)
    const tasks = await Task.find(
      withTeamScope({ _id: { $in: taskIds } }, await getTaskScope(req.user)),
    );

    const results = [];
    const auditEntries = [];

    for (const task of tasks) {
      // Security check: only creator can delete
      if (task.createdBy.toString() !== req.user._id.toString()) {
        results.push({
          taskId: task._id,
          status: "failed",
          message: "Not authorized to delete",
        });
        continue;
      }

      for (const att of task.attachments) {
        await deleteFile(att.fileUrl);
      }

      await Task.findByIdAndDelete(task._id);
      auditEntries.push(
        taskAuditEntry(req, task, "deleted", `${taskLabel(task)} deleted (bulk)`),
      );
      results.push({
        taskId: task._id,
        status: "success",
        message: "Task deleted successfully",
      });
    }
    // One batched write, only for tasks actually deleted
    AuditService.logMany(auditEntries).catch(() => {});

    return sendSuccess(res, "Bulk delete operation completed", { results });
  } catch (err) {
    return sendError(res, err.message || "Failed to bulk delete tasks", 500);
  }
};

// Tasks and Todos Combined
exports.getMyTasks = async (req, res) => {
  try {
    const userId = req.user._id;

    const [tasks, todos] = await Promise.all([
      Task.find({
        assignedTo: userId,
        status: "In Progress",
      })
        .populate("category", "name")
        .populate("assignedTo", "preferredName email")
        .populate("createdBy", "preferredName email"),

      Todo.find({
        assignedTo: userId,
        status: "In Progress",
      })
        .populate("category", "name")
        .populate("assignedTo", "preferredName email")
        .populate("createdBy", "preferredName email"),
    ]);

    // Normalize result for merged array
    const mappedTasks = tasks.map((t) => ({
      _id: t._id,
      type: "Task",
      description: t.description,
      category: t.category?.name,
      dueDate: t.dueDate,
      createdAt: t.createdAt,

      taskNumber: t.taskNumber,
      status: t.status,
      taskColor: t.taskColor,
      closingComments: t.closingComments,
      completedAt: t.completedAt,
      assignedTo: t.assignedTo,
      attachments: t.attachments,
      createdBy: t.createdBy,
      tags: t.tags,
    }));

    const mappedTodos = todos.map((t) => ({
      _id: t._id,
      type: "Todo",
      description: t.description,
      category: t.category?.name,
      createdAt: t.createdAt,

      todoNumber: t.todoNumber,
      status: t.status,
      todoColor: t.todoColor,
      closingComments: t.closingComments,
      completedAt: t.completedAt,
      assignedTo: t.assignedTo,
      attachments: t.attachments,
      createdBy: t.createdBy,
      tags: t.tags,
    }));

    const combined = [...mappedTasks, ...mappedTodos].sort(
      (a, b) => b.createdAt - a.createdAt,
    );

    return res.json({
      success: true,
      data: {
        tasks: mappedTasks,
        todos: mappedTodos,
        combined,
      },
    });
  } catch (error) {
    console.error("getMyWork error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};


const MY_TASK_VIEWS = ["all", "task", "todo"];
const MY_TASK_STATUSES = ["all", "open"]; 
const MY_TASK_SORTS = {
  
  dueDate: { _isDone: 1, _dueSort: 1, createdAt: -1, _id: 1 },

  newest: { createdAt: -1, _id: 1 },
};
const MAX_LIMIT = 100;
const FAR_FUTURE = new Date(8640000000000000); 


const toRow = (kind, numberField, hasDueDate) => ({
  _id: 1,
  kind: { $literal: kind },
  number: `$${numberField}`,
  category: 1,
  description: 1,
  dueDate: hasDueDate ? "$dueDate" : { $literal: null },
  status: 1,
  createdAt: 1,
  createdBy: 1,
});

exports.getAssignedToMe = async (req, res) => {
  try {
    const view = MY_TASK_VIEWS.includes(req.query.view)
      ? req.query.view
      : "all";

    const status = MY_TASK_STATUSES.includes(req.query.status)
      ? req.query.status
      : "all";
    const sort = MY_TASK_SORTS[req.query.sort] || MY_TASK_SORTS.dueDate;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(
      MAX_LIMIT,
      Math.max(1, parseInt(req.query.limit, 10) || 10),
    );

    // Always scoped to the caller — never taken from the query string.
    const userId = new mongoose.Types.ObjectId(String(req.user._id));
    const match = { assignedTo: userId };
    if (status === "open") match.status = { $ne: "Completed" };

    const [result] = await Task.aggregate([
      { $match: match },
      { $project: toRow("task", "taskNumber", true) },
      {
        $unionWith: {
          coll: Todo.collection.name,
          pipeline: [
            { $match: match },
            { $project: toRow("todo", "todoNumber", false) },
          ],
        },
      },
      {
        $facet: {
          // Tab counts (always for all kinds, so every tab shows its number)
          counts: [{ $group: { _id: "$kind", n: { $sum: 1 } } }],

          // Current page of the selected tab
          items: [
            ...(view === "all" ? [] : [{ $match: { kind: view } }]),
            {
              $addFields: {
                _isDone: { $eq: ["$status", "Completed"] },
                _dueSort: { $ifNull: ["$dueDate", FAR_FUTURE] },
              },
            },
            // Open items first → soonest due date → newest
            { $sort: sort },
            { $skip: (page - 1) * limit },
            { $limit: limit },
            {
              $lookup: {
                from: Category.collection.name,
                localField: "category",
                foreignField: "_id",
                as: "_category",
              },
            },
            {
              $project: {
                _id: 1,
                kind: 1,
                number: 1,
                description: 1,
                dueDate: 1,
                status: 1,
                createdAt: 1,
                createdBy: 1,
                category: {
                  $ifNull: [{ $arrayElemAt: ["$_category.name", 0] }, ""],
                },
              },
            },
          ],
        },
      },
    ]);

    const byKind = Object.fromEntries(
      (result?.counts || []).map((c) => [c._id, c.n]),
    );
    const counts = {
      task: byKind.task || 0,
      todo: byKind.todo || 0,
    };
    counts.all = counts.task + counts.todo;

    const total = counts[view];

    return sendSuccess(res, "Assigned tasks fetched successfully", {
      items: result?.items || [],
      pagination: {
        current: page,
        pages: Math.max(1, Math.ceil(total / limit)),
        total,
        limit,
      },
      counts,
    });
  } catch (err) {
    console.error("getAssignedToMe error:", err);
    return sendError(res, "Failed to fetch your tasks", 500);
  }
};
