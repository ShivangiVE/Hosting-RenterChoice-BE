const mongoose = require("mongoose");
const Task = require("../models/tasks/Task");
const Todo = require("../models/tasks/Todo");
const { getTeamIds } = require("./buildingScope");
const { sendError } = require("./response");

/**
 * Record-level team scope for Tasks and To-Dos (same rule as the lists:
 * getTasks / getTodos): created by OR assigned to a team member.
 * Admin → null (unscoped). getTeamIds = resolveTeamUserIds with a
 * fallback to the user themselves.
 */
const teamScope = async (user) => {
  const teamIds = await getTeamIds(user);
  if (teamIds === null) return null;
  return {
    $or: [
      { createdBy: { $in: teamIds } },
      { assignedTo: { $in: teamIds } },
    ],
  };
};

const getTaskScope = teamScope;
const getTodoScope = teamScope;

/** Combine a filter with a scope without clobbering $or (null scope = unchanged) */
const withTeamScope = (filter, scope) =>
  scope ? { $and: [filter, scope] } : filter;

const findInScope = (Model) => async (req, id, select) => {
  if (!mongoose.isValidObjectId(id)) return null;
  const scope = await teamScope(req.user);
  const query = Model.findOne(withTeamScope({ _id: id }, scope));
  if (select) query.select(select);
  return query;
};

const findTaskInScope = findInScope(Task);
const findTodoInScope = findInScope(Todo);

/**
 * Handler guards: invalid id → 400 "Invalid <entity> id", missing or out of
 * scope → 404 "<Entity> not found". Send the error and return false.
 */
const ensureInScope = (finder, label) => async (req, res, id) => {
  if (!mongoose.isValidObjectId(id)) {
    sendError(res, `Invalid ${label.toLowerCase()} id`, 400);
    return false;
  }
  if (!(await finder(req, id, "_id"))) {
    sendError(res, `${label} not found`, 404);
    return false;
  }
  return true;
};

const ensureTaskInScope = ensureInScope(findTaskInScope, "Task");
const ensureTodoInScope = ensureInScope(findTodoInScope, "Todo");

module.exports = {
  getTaskScope,
  getTodoScope,
  withTeamScope,
  findTaskInScope,
  findTodoInScope,
  ensureTaskInScope,
  ensureTodoInScope,
};
