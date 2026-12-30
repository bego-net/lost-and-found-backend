import mongoose from "mongoose";
import ChatbotConversation from "../models/ChatbotConversation.js";
import { processChatMessage, ChatbotError } from "../services/chatbotService.js";

/**
 * Centralized safe error responder for chatbot endpoints (no stack traces or secrets).
 */
function handleControllerError(res, error, fallbackMessage) {
  if (error instanceof ChatbotError) {
    return res.status(error.statusCode).json({
      success: false,
      code: error.code,
      message: error.message,
    });
  }

  if (error?.name === "ValidationError" || error?.name === "CastError") {
    return res.status(400).json({
      success: false,
      code: "VALIDATION_ERROR",
      message: "Invalid request data.",
    });
  }

  return res.status(500).json({
    success: false,
    code: "INTERNAL_ERROR",
    message: fallbackMessage || "Something went wrong. Please try again.",
  });
}

/**
 * POST /api/chatbot/message
 * Send a message to the AI assistant and receive a grounded response.
 */
export async function postChatMessage(req, res) {
  try {
    const userId = req.user?._id;
    const { message, conversationId = null } = req.body || {};

    if (typeof message !== "string" || !message.trim()) {
      return res.status(400).json({
        success: false,
        code: "INVALID_MESSAGE",
        message: "A non-empty message string is required.",
      });
    }

    if (message.trim().length > 2000) {
      return res.status(400).json({
        success: false,
        code: "MESSAGE_TOO_LONG",
        message: "Message must not exceed 2000 characters.",
      });
    }

    if (
      conversationId !== null &&
      conversationId !== undefined &&
      conversationId !== "" &&
      !mongoose.Types.ObjectId.isValid(conversationId)
    ) {
      return res.status(400).json({
        success: false,
        code: "INVALID_CONVERSATION_ID",
        message: "Invalid conversation ID.",
      });
    }

    const result = await processChatMessage({
      userId,
      message,
      conversationId: conversationId || null,
    });

    return res.json({
      success: true,
      reply: result.reply,
      conversationId: result.conversationId,
      items: result.items,
      suggestedActions: result.suggestedActions,
    });
  } catch (error) {
    return handleControllerError(
      res,
      error,
      "Unable to process your message right now."
    );
  }
}

/**
 * GET /api/chatbot/conversations
 * Return the authenticated user's conversations with pagination.
 */
export async function getConversations(req, res) {
  try {
    const userId = req.user?._id;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 20, 50));
    const status = req.query.status === "archived" ? "archived" : "active";

    const filter = { user: userId, status };
    const skip = (page - 1) * limit;

    const [conversations, total] = await Promise.all([
      ChatbotConversation.find(filter)
        .select("title status lastMessageAt createdAt updatedAt")
        .sort({ lastMessageAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      ChatbotConversation.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      page,
      limit,
      total,
      conversations,
    });
  } catch (error) {
    return handleControllerError(
      res,
      error,
      "Failed to load conversations."
    );
  }
}

/**
 * GET /api/chatbot/conversations/:id
 * Return full conversation history only if the authenticated user owns it.
 */
export async function getConversationById(req, res) {
  try {
    const { id } = req.params;
    const userId = req.user?._id;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_CONVERSATION_ID",
        message: "Invalid conversation ID.",
      });
    }

    const conversation = await ChatbotConversation.findById(id).lean();
    if (!conversation) {
      return res.status(404).json({
        success: false,
        code: "CONVERSATION_NOT_FOUND",
        message: "Conversation not found.",
      });
    }

    if (String(conversation.user) !== String(userId)) {
      return res.status(403).json({
        success: false,
        code: "UNAUTHORIZED_CONVERSATION",
        message: "You do not have permission to access this conversation.",
      });
    }

    return res.json({
      success: true,
      conversation,
    });
  } catch (error) {
    return handleControllerError(
      res,
      error,
      "Failed to load conversation history."
    );
  }
}

/**
 * DELETE /api/chatbot/conversations/:id
 * Archive (soft-delete) the authenticated user's conversation.
 */
export async function archiveConversation(req, res) {
  try {
    const { id } = req.params;
    const userId = req.user?._id;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_CONVERSATION_ID",
        message: "Invalid conversation ID.",
      });
    }

    const conversation = await ChatbotConversation.findById(id);
    if (!conversation) {
      return res.status(404).json({
        success: false,
        code: "CONVERSATION_NOT_FOUND",
        message: "Conversation not found.",
      });
    }

    if (String(conversation.user) !== String(userId)) {
      return res.status(403).json({
        success: false,
        code: "UNAUTHORIZED_CONVERSATION",
        message: "You do not have permission to archive this conversation.",
      });
    }

    conversation.status = "archived";
    await conversation.save();

    return res.json({
      success: true,
      message: "Conversation archived successfully.",
      conversationId: conversation._id.toString(),
    });
  } catch (error) {
    return handleControllerError(
      res,
      error,
      "Failed to archive conversation."
    );
  }
}
