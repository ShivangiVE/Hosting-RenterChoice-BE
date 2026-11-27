const mongoose = require("mongoose");
const Todo = require("../../models/tasks/Todo");
const User = require("../../models/User");
const Category = require("../../models/repairCategories");
const { sendSuccess, sendError } = require("../../utils/response");
const Counter = require("../../utils/Counter");
const { uploadFile, deleteFile } = require("../../utils/storageService");
const { createNotification } = require("../../services/notificationService");
const { getIO } = require("../../../socket");
const {
  getTodoScope,
  withTeamScope,
  ensureTodoInScope,
} = require("../../utils/taskScope");
const AuditService = require("../../services/auditService");
const {
  diffFields,
  TODO_AUDIT_FIELDS,
} = require("../../services/audit/diffFields");

// Fields the edit modals send (EditTodoModal / MyTodos / by-tags pages);
// status, createdBy, completedAt and closingComments only change through
// their own endpoints
const TODO_EDITABLE_FIELDS = [
  "category",
  "description",
  "tags",
  "assignedTo",
  "todoColor",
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
// No building/portfolio hints: todo rows stay off those feeds.
const todoLabel = (todo) => todo?.todoNumber || "Todo";
const todoAuditEntry = (req, todo, action, actionDetails, changes = []) => ({
  entityType: "todo",
  entityId: todo._id,
  action,
  actionDetails,
  changes,
  performedBy: req.user._id,
  ipAddress: req.ip,
  userAgent: req.get("User-Agent"),
});
const auditTodo = (...args) =>
  AuditService.logActivity(todoAuditEntry(...args)).catch(() => {});

//  Increment (used only when creating)
const getNextSequence = async (sequenceName) => {
  const counter = await Counter.findByIdAndUpdate(
    sequenceName,
    { $inc: { sequence_value: 1 } },
    { new: true, upsert: true },
  );
  return counter.sequence_value;
};

//  Peek (used when previewing in modal, no increment)
const peekNextSequence = async (sequenceName) => {
  const counter = await Counter.findById(sequenceName);
  return counter ? counter.sequence_value + 1 : 1;
};

const formatSequence = (prefix, number) => {
  return `${prefix} #${number.toString().padStart(4, "0")}`;
};

// ------------------ Peek Todo Number ------------------
exports.getNextTodoNumber = async (req, res) => {
  try {
    const nextNumber = await peekNextSequence("todo"); // no increment
    return sendSuccess(res, "Next todo number fetched successfully", {
      nextNumber: formatSequence("TODO", nextNumber),
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch todo counter", 500);
  }
};

// CREATE Todo
exports.createTodo = async (req, res) => {
  try {
    const { category, description, tags, todoColor } = req.body;
   
    const assignedTo = req.body.assignedTo || undefined;

    if (!mongoose.isValidObjectId(category)) {
      return sendError(res, "Please select a category.", 400);
    }
    if (assignedTo && !mongoose.isValidObjectId(assignedTo)) {
      return sendError(res, "Invalid assigned user.", 400);
    }

    const categoryDoc = await Category.findOne({ _id: category, type: "todo" });
    if (!categoryDoc) {
      return sendError(res, "Invalid category. Must be a todo category.", 400);
    }

    if (assignedTo) {
      const assignedUser = await User.findById(assignedTo);
      if (!assignedUser) {
        return sendError(res, "Invalid assigned user. User not found.", 400);
      }
    }

    // Validate BEFORE using up a number or uploading files
    const todo = new Todo({
      todoNumber: "PENDING",
      category,
      description,
      tags: cleanTags(tags),
      assignedTo,
      todoColor: todoColor || undefined,
      status: "In Progress",
      createdBy: req.user._id,
    });

    try {
      await todo.validate();
    } catch (validationErr) {
      const firstError = Object.values(validationErr.errors || {})[0];
      return sendError(
        res,
        firstError?.message || "Please fill in all required fields.",
        400,
      );
    }

    const attachments = [];
    if (req.files?.length) {
      for (const file of req.files) {
        const fileUrl = await uploadFile(file, "uploads/Repair/todos");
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
    todo.attachments = attachments;

    const nextNumber = await getNextSequence("todo");
    todo.todoNumber = formatSequence("TODO", nextNumber);

    await todo.save();
    auditTodo(req, todo, "created", `${todoLabel(todo)} created`);

    sendSuccess(res, "Todo created successfully", { todo }, 201);

    //  Notify Inspection Clerk
    if (assignedTo) {
      try {
        const clerk = await User.findById(assignedTo).select("role");

        if (clerk?.role === "InspectionClerk") {
          await createNotification({
            user: assignedTo,
            actorId: req.user._id,
            role: "InspectionClerk",
            type: "TODO_ASSIGNED_CLERK",
            title: "New Todo Assigned",
            message: `Todo ${todo.todoNumber} has been assigned to you.`,
            entityType: "Todo",
            entityId: todo._id,
          });

          getIO().to(`user:${assignedTo}`).emit("clerk:new-todo", {
            todoId: todo._id,
          });
        }
      } catch (err) {
        console.error("Todo notification failed:", err);
      }
    }
  } catch (err) {
    return sendError(res, err.message || "Failed to create todo", 500);
  }
};

// GET Todos
exports.getTodos = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    // Team scope is ANDed at query time, so ?user / myView stay inside it
    const teamScope = await getTodoScope(req.user);

    let filter = {};

    const { category, user, assignedTo, tags, todoColor, status, myView } =
      req.query;

    if (category) filter.category = category;
    if (assignedTo) filter.assignedTo = assignedTo;
    if (todoColor) filter.todoColor = todoColor;
    if (tags) filter.tags = { $in: tags.split(",") };
    if (status) filter.status = status;

    // filter for tasks assigned to OR created by the user
    // if (user) {
    //   filter.$or = [{ assignedTo: user }, { createdBy: user }];
    // }

    // Special "My View" filter logic
    if (myView === "true") {
      filter.$or = [
        {
          createdBy: req.user._id,
          assignedTo: { $ne: req.user._id },
        },
      ];
    } else if (user) {
      filter.$or = [{ assignedTo: user }, { createdBy: user }];
    }

    filter = withTeamScope(filter, teamScope);

    const [todos, total] = await Promise.all([
      Todo.find(filter)
        .populate("category", "name")
        .populate("assignedTo", "preferredName email")
        .populate("createdBy", "preferredName email")
        .skip(skip)
        .limit(limit)
        .sort({ createdAt: -1 }),
      Todo.countDocuments(filter),
    ]);

    // Map todos to include fallback if user or category missing
    const mappedTodos = todos.map((todo) => ({
      ...todo.toObject(),
      assignedTo: todo.assignedTo
        ? todo.assignedTo
        : { preferredName: "", email: "" },
      createdBy: todo.createdBy
        ? todo.createdBy
        : { preferredName: "", email: "" },
      category: todo.category ? todo.category : { name: "" },
    }));

    return sendSuccess(res, "Todos fetched successfully", {
      todos: mappedTodos,
      total,
      page,
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch todos", 500);
  }
};

// GET Todos by Tags (Portfolio/Building)
exports.getTodosByTags = async (req, res) => {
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

    // Add user filter (todos assigned to OR created by the user)
    if (user) {
      filter.$or = [{ assignedTo: user }, { createdBy: user }];
    }

    if (req.query.status) {
      filter.status = req.query.status;
    }

    // Team scope (Admin unscoped)
    filter = withTeamScope(filter, await getTodoScope(req.user));

    const [todos, total] = await Promise.all([
      Todo.find(filter)
        .populate("category", "name")
        .populate("assignedTo", "preferredName email")
        .populate("createdBy", "preferredName email")
        .skip(skip)
        .limit(limit)
        .sort({ createdAt: -1 }),
      Todo.countDocuments(filter),
    ]);

    const mappedTodos = todos.map((todo) => ({
      ...todo.toObject(),
      assignedTo: todo.assignedTo || { preferredName: "", email: "" },
      createdBy: todo.createdBy || { preferredName: "", email: "" },
      category: todo.category || { name: "" },
    }));

    return sendSuccess(res, "Todos fetched successfully", {
      todos: mappedTodos,
      total,
      page,
      pages: Math.ceil(total / limit),
      filterInfo: {
        tagType,
        matchedTags: prefixedTags,
      },
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch todos by tags", 500);
  }
};

// GET Todo Details by ID
exports.getTodoDetails = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureTodoInScope(req, res, id))) return;

    const todo = await Todo.findById(id)
      .populate("category", "name")
      .populate("assignedTo", "preferredName email")
      .populate("createdBy", "preferredName email");

    if (!todo) return sendError(res, "Todo not found", 404);

    // Map to include fallbacks
    const mappedTodo = {
      ...todo.toObject(),
      assignedTo: todo.assignedTo
        ? todo.assignedTo
        : { preferredName: "", email: "" },
      createdBy: todo.createdBy
        ? todo.createdBy
        : { preferredName: "", email: "" },
      category: todo.category ? todo.category : { name: "" },
    };

    return sendSuccess(res, "Todo details fetched successfully", {
      todo: mappedTodo,
    });
  } catch (err) {
    return sendError(res, err.message || "Failed to fetch todo details", 500);
  }
};

// UPDATE Todo
exports.updateTodo = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureTodoInScope(req, res, id))) return;

    // Whitelist: only the editable fields (+ the attachments keep-list)
    const updateData = pickFields(req.body, [
      ...TODO_EDITABLE_FIELDS,
      "existingAttachments",
    ]);
    if (updateData.tags !== undefined) {
      updateData.tags = cleanTags(updateData.tags);
    }

    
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

    if (updateData.category) {
      const categoryDoc = await Category.findOne({
        _id: updateData.category,
        type: "todo",
      });
      if (!categoryDoc) {
        return sendError(
          res,
          "Invalid category. Must be a todo category.",
          400,
        );
      }
    }

    if (updateData.assignedTo) {
      const assignedUser = await User.findById(updateData.assignedTo);
      if (!assignedUser) {
        return sendError(res, "Invalid assigned user. User not found.", 400);
      }
    }

    // Get existing todo
    const existingTodo = await Todo.findById(id);
    if (!existingTodo) {
      return sendError(res, "Todo not found", 404);
    }

    // Handle file attachments
    let attachments = [];

    // Handle existing attachments - only keep those specified
    if (
      updateData.existingAttachments &&
      Array.isArray(updateData.existingAttachments)
    ) {
      attachments = existingTodo.attachments.filter((att) =>
        updateData.existingAttachments.includes(att.fileUrl),
      );
    }

    // Add new uploaded files
    if (req.files?.length) {
      for (const file of req.files) {
        const fileUrl = await uploadFile(file, "uploads/Repair/todos");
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

    const removed = existingTodo.attachments.filter(
      (att) => !attachments.some((a) => a.fileUrl === att.fileUrl),
    );
    for (const r of removed) await deleteFile(r.fileUrl);

    updateData.attachments = attachments;
    delete updateData.existingAttachments;

    const todo = await Todo.findByIdAndUpdate(id, updateData, { new: true })
      .populate("category", "name")
      .populate("assignedTo", "preferredName email")
      .populate("createdBy", "preferredName email");

    // Audit: only fields that actually changed; reassignment → "assigned"
    if (todo) {
      const changes = diffFields(existingTodo, todo, TODO_AUDIT_FIELDS);
      if (changes.length) {
        const reassigned = changes.some((c) => c.field === "assignedTo");
        auditTodo(
          req,
          todo,
          reassigned ? "assigned" : "updated",
          `${todoLabel(todo)} ${reassigned ? "reassigned" : "updated"}`,
          changes,
        );
      }
    }

    sendSuccess(res, "Todo updated successfully", { todo });

    const newAssignee = updateData.assignedTo;
    if (
      newAssignee &&
      String(newAssignee) !== String(existingTodo.assignedTo)
    ) {
      try {
        const clerk = await User.findById(newAssignee).select("role");

        if (clerk?.role === "InspectionClerk") {
          await createNotification({
            user: newAssignee,
            actorId: req.user._id,
            role: "InspectionClerk",
            type: "TODO_ASSIGNED_CLERK",
            title: "Todo Assigned to You",
            message: `Todo ${todo.todoNumber} has been assigned to you.`,
            entityType: "Todo",
            entityId: todo._id,
          });

          getIO().to(`user:${newAssignee}`).emit("clerk:new-todo", {
            todoId: todo._id,
          });
        }
      } catch (err) {
        console.error("Todo reassignment notification failed:", err);
      }
    }
  } catch (err) {
    console.error("Update todo error:", err);
    return sendError(res, err.message || "Failed to update todo", 500);
  }
};

// CLOSE Todo
exports.closeTodo = async (req, res) => {
  try {
    const { id } = req.params;
    const { closingComments } = req.body;

    if (!(await ensureTodoInScope(req, res, id))) return;

    const todo = await Todo.findById(id);
    if (!todo) return sendError(res, "Todo not found", 404);

    // Ensure only creator or assigned user can close
    if (
      todo.createdBy.toString() !== req.user._id.toString() &&
      todo.assignedTo.toString() !== req.user._id.toString()
    ) {
      return sendError(res, "You are not authorized to close this todo", 403);
    }

    // Check if already closed
    if (todo.status === "Completed") {
      return sendError(res, "Todo is already closed", 400);
    }

    const before = {
      status: todo.status,
      closingComments: todo.closingComments,
    };
    todo.status = "Completed";
    todo.completedAt = new Date();
    if (closingComments) todo.closingComments = closingComments;
    await todo.save();
    // closingComments is text-only in the diff ("changed", never the text)
    auditTodo(
      req,
      todo,
      "completed",
      `${todoLabel(todo)} closed`,
      diffFields(before, todo, ["status", "closingComments"]),
    );

    return sendSuccess(res, "Todo closed successfully", { todo });
  } catch (err) {
    return sendError(res, err.message || "Failed to close todo", 500);
  }
};

// BULK CLOSE Todos
exports.bulkCloseTodos = async (req, res) => {
  try {
    const { todoIds } = req.body;

    if (!todoIds || !Array.isArray(todoIds) || !todoIds.length) {
      return sendError(res, "No todos selected for bulk close", 400);
    }

    // Team scope: out-of-scope ids are skipped (Admin unscoped)
    const todos = await Todo.find(
      withTeamScope({ _id: { $in: todoIds } }, await getTodoScope(req.user)),
    );
    const results = [];
    const auditEntries = [];

    for (const todo of todos) {
      // Security check: only creator or assigned user can close
      if (
        todo.createdBy.toString() !== req.user._id.toString() &&
        todo.assignedTo.toString() !== req.user._id.toString()
      ) {
        results.push({
          todoId: todo._id,
          status: "failed",
          message: "Not authorized to close",
        });
        continue;
      }

      if (todo.status === "Completed") {
        results.push({
          todoId: todo._id,
          status: "failed",
          message: "Todo already closed",
        });
        continue;
      }

      const before = {
        status: todo.status,
        closingComments: todo.closingComments,
      };
      todo.status = "Completed";
      todo.completedAt = new Date();
      todo.closingComments =
        "Note: To add comments, please close todos individually.";
      await todo.save();
      auditEntries.push(
        todoAuditEntry(
          req,
          todo,
          "completed",
          `${todoLabel(todo)} closed (bulk)`,
          diffFields(before, todo, ["status", "closingComments"]),
        ),
      );

      results.push({
        todoId: todo._id,
        status: "success",
        message: "Todo closed successfully",
      });
    }
    // One batched write, only for todos actually closed
    AuditService.logMany(auditEntries).catch(() => {});

    return sendSuccess(res, "Bulk close operation completed", { results });
  } catch (err) {
    return sendError(res, err.message || "Failed to bulk close todos", 500);
  }
};

// DELETE Todo
exports.deleteTodo = async (req, res) => {
  try {
    const { id } = req.params;

    if (!(await ensureTodoInScope(req, res, id))) return;

    // Find the todo first
    const todo = await Todo.findById(id);
    if (!todo) return sendError(res, "Todo not found", 404);

    // Check if the logged-in user is the creator
    if (todo.createdBy.toString() !== req.user._id.toString()) {
      return sendError(res, "You are not authorized to delete this todo", 403);
    }
    for (const att of todo.attachments) await deleteFile(att.fileUrl);
    // Delete todo
    await Todo.findByIdAndDelete(id);
    auditTodo(req, todo, "deleted", `${todoLabel(todo)} deleted`);
    return sendSuccess(res, "Todo deleted successfully");
  } catch (err) {
    return sendError(res, err.message || "Failed to delete todo", 500);
  }
};

// BULK DELETE Todos
exports.bulkDeleteTodos = async (req, res) => {
  try {
    const { todoIds } = req.body;
    if (!todoIds || !Array.isArray(todoIds) || !todoIds.length) {
      return sendError(res, "No todos selected for bulk delete", 400);
    }

    // Team scope: out-of-scope ids are skipped (Admin unscoped)
    const todos = await Todo.find(
      withTeamScope({ _id: { $in: todoIds } }, await getTodoScope(req.user)),
    );

    const results = [];
    const auditEntries = [];

    for (const todo of todos) {
      // Security check: only creator can delete
      if (todo.createdBy.toString() !== req.user._id.toString()) {
        results.push({
          todoId: todo._id,
          status: "failed",
          message: "Not authorized to delete",
        });
        continue;
      }

      for (const att of todo.attachments) await deleteFile(att.fileUrl);

      await Todo.findByIdAndDelete(todo._id);
      auditEntries.push(
        todoAuditEntry(req, todo, "deleted", `${todoLabel(todo)} deleted (bulk)`),
      );
      results.push({
        todoId: todo._id,
        status: "success",
        message: "Todo deleted successfully",
      });
    }
    // One batched write, only for todos actually deleted
    AuditService.logMany(auditEntries).catch(() => {});

    return sendSuccess(res, "Bulk delete operation completed", { results });
  } catch (err) {
    return sendError(res, err.message || "Failed to bulk delete todos", 500);
  }
};
