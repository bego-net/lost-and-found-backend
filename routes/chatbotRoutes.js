import express from "express";
import rateLimit from "express-rate-limit";
import { protect } from "../middleware/authMiddleware.js";
import {
  postChatMessage,
  getConversations,
  getConversationById,
  archiveConversation,
} from "../controllers/chatbotController.js";

const router = express.Router();

/**
 * Dedicated chatbot rate limiter: 20 message requests per 5 minutes per user/IP.
 */
export const chatbotMessageLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.user?._id ? req.user._id.toString() : req.ip),
  message: {
    success: false,
    code: "RATE_LIMIT_EXCEEDED",
    message: "Too many chatbot requests. Please wait a few minutes and try again.",
  },
});

// Tight body size limit for chatbot payloads
router.use(express.json({ limit: "32kb" }));

// All chatbot routes require authentication
router.use(protect);

router.post("/message", chatbotMessageLimiter, postChatMessage);
router.get("/conversations", getConversations);
router.get("/conversations/:id", getConversationById);
router.delete("/conversations/:id", archiveConversation);

export default router;
