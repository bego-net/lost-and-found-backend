import mongoose from "mongoose";

export const MAX_CHATBOT_MESSAGES = 50;
export const CHATBOT_CONTEXT_WINDOW = 15;

const AttachedItemSchema = new mongoose.Schema(
  {
    itemId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Item",
      required: true,
    },
    title: {
      type: String,
      trim: true,
      default: "",
    },
    type: {
      type: String,
      enum: ["lost", "found"],
    },
    category: {
      type: String,
      trim: true,
      default: "",
    },
    location: {
      type: String,
      trim: true,
      default: "",
    },
    image: {
      type: String,
      trim: true,
      default: "",
    },
    similarity: {
      type: Number,
      min: 0,
      max: 100,
    },
  },
  { _id: false }
);

const ChatbotMessageSchema = new mongoose.Schema(
  {
    role: {
      type: String,
      enum: ["user", "assistant"],
      required: true,
    },
    content: {
      type: String,
      required: true,
      trim: true,
      maxlength: 8000,
    },
    attachedItems: {
      type: [AttachedItemSchema],
      default: [],
    },
    toolsUsed: {
      type: [String],
      default: [],
    },
    createdAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: true }
);

/**
 * AI Chatbot Conversation Model
 * Kept strictly separate from user-to-user Conversation and Message models.
 */
const ChatbotConversationSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    title: {
      type: String,
      trim: true,
      default: "New Chat",
      maxlength: 120,
    },
    status: {
      type: String,
      enum: ["active", "archived"],
      default: "active",
      index: true,
    },
    messages: {
      type: [ChatbotMessageSchema],
      default: [],
    },
    lastMessageAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  { timestamps: true }
);

// Compound index for fast per-user conversation listing sorted by recent activity
ChatbotConversationSchema.index({ user: 1, lastMessageAt: -1 });
ChatbotConversationSchema.index({ user: 1, status: 1, lastMessageAt: -1 });

/**
 * Enforce bounded message retention on save so documents never grow past MongoDB limits.
 * Retains the most recent MAX_CHATBOT_MESSAGES turns.
 */
ChatbotConversationSchema.pre("save", function (next) {
  if (Array.isArray(this.messages) && this.messages.length > MAX_CHATBOT_MESSAGES) {
    this.messages = this.messages.slice(-MAX_CHATBOT_MESSAGES);
  }
  if (Array.isArray(this.messages) && this.messages.length > 0) {
    const latest = this.messages[this.messages.length - 1];
    this.lastMessageAt = latest.createdAt || new Date();
  }
  next();
});

/**
 * Append a message while enforcing the retention cap and updating lastMessageAt.
 */
ChatbotConversationSchema.methods.appendMessage = function (messageData) {
  const createdAt = messageData.createdAt || new Date();
  this.messages.push({
    ...messageData,
    createdAt,
  });
  if (this.messages.length > MAX_CHATBOT_MESSAGES) {
    this.messages = this.messages.slice(-MAX_CHATBOT_MESSAGES);
  }
  this.lastMessageAt = createdAt;
  return this.messages[this.messages.length - 1];
};

/**
 * Return the most recent N messages for bounded LLM context windows.
 */
ChatbotConversationSchema.methods.getRecentMessages = function (limit = CHATBOT_CONTEXT_WINDOW) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || CHATBOT_CONTEXT_WINDOW, MAX_CHATBOT_MESSAGES));
  if (!Array.isArray(this.messages)) return [];
  return this.messages.slice(-safeLimit);
};

export default mongoose.model("ChatbotConversation", ChatbotConversationSchema);
