const mongoose = require("mongoose");

const messageSchema = new mongoose.Schema(
  {
    conversation: { type: mongoose.Schema.Types.ObjectId, ref: "Conversation" },
    sender: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    content: String,
    type: {
      type: String,
      enum: ["text", "image", "file"],
      default: "text",
    },
    readBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    // Owner chats: id made by the client, so a retried send is saved once
    clientId: String,
  },
  { timestamps: true }
);

// Thread paging
messageSchema.index({ conversation: 1, createdAt: -1, _id: -1 });
messageSchema.index(
  { conversation: 1, sender: 1, clientId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientId: { $type: "string" } },
  },
);

module.exports = mongoose.model("Message", messageSchema);
