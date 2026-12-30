import mongoose from "mongoose";
import ChatbotConversation from "../models/ChatbotConversation.js";
import Item from "../models/Item.js";
import Match from "../models/Match.js";
import {
  processChatMessage,
  ChatbotError,
} from "../services/chatbotService.js";
import {
  getConversations,
  getConversationById,
  archiveConversation,
} from "../controllers/chatbotController.js";
import { chatbotMessageLimiter } from "../routes/chatbotRoutes.js";

function createQueryStub(resolveValue) {
  return {
    select() {
      return this;
    },
    populate() {
      return this;
    },
    sort() {
      return this;
    },
    skip() {
      return this;
    },
    limit() {
      return this;
    },
    lean() {
      return Promise.resolve(resolveValue);
    },
  };
}

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
    set(k, v) {
      this.headers[k] = v;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function makeOpenRouterResponse(messageObj, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({
      choices: [{ message: messageObj }],
    }),
  });
}

async function runTests() {
  console.log("=== Starting Phase 2 AI Chatbot LLM & API Tests ===");
  let passed = 0;
  let failed = 0;

  function assert(condition, message) {
    if (condition) {
      console.log(`✅ PASS: ${message}`);
      passed++;
    } else {
      console.error(`❌ FAIL: ${message}`);
      failed++;
    }
  }

  const userA = new mongoose.Types.ObjectId();
  const userB = new mongoose.Types.ObjectId();
  const lostItemId = new mongoose.Types.ObjectId();
  const foundItemId = new mongoose.Types.ObjectId();

  // In-memory store for ChatbotConversation documents
  const convoStore = new Map();

  class MockConversation extends ChatbotConversation {
    async save() {
      if (!this._id) this._id = new mongoose.Types.ObjectId();
      convoStore.set(this._id.toString(), this);
      return this;
    }
  }
  MockConversation.findById = async (id) => convoStore.get(String(id)) || null;

  const baseEnv = {
    OPENROUTER_API_KEY: "test-openrouter-key",
    CHATBOT_MODEL: "test/model",
    CHATBOT_TIMEOUT_MS: "5000",
    CHATBOT_MAX_TOOL_CALLS: "5",
  };

  const mockItems = [
    {
      _id: lostItemId,
      title: "Black Leather Wallet",
      description: "Lost near Adama bus station",
      type: "lost",
      category: "wallet",
      normalizedCategory: "wallet",
      location: "Adama",
      status: "open",
      images: ["/uploads/wallet.jpg"],
      imageEmbeddings: [{ imageUrl: "/uploads/wallet.jpg", embedding: [1, 0, 0] }],
      user: { _id: userA, name: "Alice", email: "alice@secret.test", profileImage: "" },
      createdAt: new Date("2026-12-20"),
    },
    {
      _id: foundItemId,
      title: "Found Black Wallet",
      description: "Found in Adama",
      type: "found",
      category: "wallet",
      normalizedCategory: "wallet",
      location: "Adama",
      status: "open",
      images: ["/uploads/found-wallet.jpg"],
      imageEmbeddings: [{ imageUrl: "/uploads/found-wallet.jpg", embedding: [0.99, 0.05, 0] }],
      user: { _id: userB, name: "Bob", email: "bob@secret.test", profileImage: "" },
      createdAt: new Date("2026-12-21"),
    },
  ];

  const origItemFind = Item.find;
  const origItemFindById = Item.findById;
  const origMatchFind = Match.find;
  const origConvoFind = ChatbotConversation.find;
  const origConvoCount = ChatbotConversation.countDocuments;
  const origConvoFindById = ChatbotConversation.findById;

  try {
    Item.find = () => createQueryStub(mockItems);
    Item.findById = (id) => {
      const item = mockItems.find((i) => String(i._id) === String(id)) || null;
      return createQueryStub(item);
    };
    Match.find = () => createQueryStub([]);

    // ------------------------------------------------------------------
    // 1. New conversation creation + 4. User/assistant persistence + 5. searchItems tool
    // ------------------------------------------------------------------
    let turnCall = 0;
    const searchFetch = async () => {
      turnCall++;
      if (turnCall === 1) {
        return makeOpenRouterResponse({
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "searchItems",
                arguments: JSON.stringify({ query: "wallet", type: "found", location: "Adama" }),
              },
            },
          ],
        });
      }
      return makeOpenRouterResponse({
        role: "assistant",
        content: "I found a matching black wallet in Adama.",
      });
    };

    const res1 = await processChatMessage(
      { userId: userA, message: "I lost my black wallet in Adama", conversationId: null },
      { env: baseEnv, fetchImpl: searchFetch, ConversationModel: MockConversation }
    );

    assert(
      res1.success === true &&
        Boolean(res1.conversationId) &&
        res1.reply.includes("black wallet") &&
        res1.toolsUsed.includes("searchItems") &&
        res1.items.length === 2,
      "1 & 5. New conversation creation + searchItems tool calling succeeds"
    );

    const savedConvo = convoStore.get(res1.conversationId);
    assert(
      savedConvo &&
        savedConvo.messages.length === 2 &&
        savedConvo.messages[0].role === "user" &&
        savedConvo.messages[1].role === "assistant" &&
        savedConvo.messages[1].toolsUsed.includes("searchItems") &&
        savedConvo.messages[1].attachedItems.length === 2,
      "4. User and assistant messages, toolsUsed, and attachedItems are persisted"
    );

    // ------------------------------------------------------------------
    // 2. Existing conversation continuation
    // ------------------------------------------------------------------
    const continueFetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const hasPriorTurn = body.messages.some((m) => m.content === "I lost my black wallet in Adama");
      return makeOpenRouterResponse({
        role: "assistant",
        content: hasPriorTurn ? "Continuing from your wallet search." : "Missing context.",
      });
    };

    const res2 = await processChatMessage(
      { userId: userA, message: "Any updates?", conversationId: res1.conversationId },
      { env: baseEnv, fetchImpl: continueFetch, ConversationModel: MockConversation }
    );
    assert(
      res2.conversationId === res1.conversationId &&
        res2.reply === "Continuing from your wallet search." &&
        convoStore.get(res1.conversationId).messages.length === 4,
      "2. Existing conversation continuation preserves context and appends messages"
    );

    // ------------------------------------------------------------------
    // 3. Conversation ownership verification
    // ------------------------------------------------------------------
    let ownershipBlocked = false;
    try {
      await processChatMessage(
        { userId: userB, message: "Read user A chat", conversationId: res1.conversationId },
        { env: baseEnv, fetchImpl: continueFetch, ConversationModel: MockConversation }
      );
    } catch (err) {
      ownershipBlocked = err instanceof ChatbotError && err.statusCode === 403;
    }
    assert(ownershipBlocked, "3. Conversation ownership blocks access by another user (403)");

    // ------------------------------------------------------------------
    // 6. Tool calling with findSimilarItems + 7. Multiple tool calls
    // ------------------------------------------------------------------
    let multiCall = 0;
    const multiToolFetch = async () => {
      multiCall++;
      if (multiCall === 1) {
        return makeOpenRouterResponse({
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_sim",
              type: "function",
              function: {
                name: "findSimilarItems",
                arguments: JSON.stringify({ itemId: lostItemId.toString() }),
              },
            },
            {
              id: "call_guide",
              type: "function",
              function: {
                name: "getReportingGuidance",
                arguments: JSON.stringify({ type: "lost" }),
              },
            },
          ],
        });
      }
      return makeOpenRouterResponse({
        role: "assistant",
        content: "Here are similar items and reporting steps.",
      });
    };

    const resMulti = await processChatMessage(
      { userId: userA, message: "Find matches for my wallet and how to report", conversationId: null },
      { env: baseEnv, fetchImpl: multiToolFetch, ConversationModel: MockConversation }
    );
    assert(
      resMulti.toolsUsed.includes("findSimilarItems") &&
        resMulti.toolsUsed.includes("getReportingGuidance") &&
        resMulti.items.some((i) => i.itemId === foundItemId.toString()),
      "6 & 7. Multiple tool calls (findSimilarItems + getReportingGuidance) execute in one turn"
    );

    // ------------------------------------------------------------------
    // 8. Invalid tool arguments + 9. Unknown tool rejection
    // ------------------------------------------------------------------
    let badToolStep = 0;
    let sawBadArgError = false;
    let sawUnknownToolError = false;
    const badToolFetch = async (_url, opts) => {
      badToolStep++;
      if (badToolStep === 1) {
        return makeOpenRouterResponse({
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_bad_arg",
              type: "function",
              function: {
                name: "getItemDetails",
                arguments: JSON.stringify({ itemId: "invalid-id" }),
              },
            },
            {
              id: "call_unknown",
              type: "function",
              function: {
                name: "deleteAllItems",
                arguments: "{}",
              },
            },
          ],
        });
      }
      const body = JSON.parse(opts.body);
      const toolMsgs = body.messages.filter((m) => m.role === "tool");
      sawBadArgError = toolMsgs.some((m) => m.content.includes("Valid 24-character itemId"));
      sawUnknownToolError = toolMsgs.some((m) => m.content.includes("not permitted"));
      return makeOpenRouterResponse({
        role: "assistant",
        content: "Handled invalid tool safely.",
      });
    };

    const resBadTool = await processChatMessage(
      { userId: userA, message: "Test invalid tool", conversationId: null },
      { env: baseEnv, fetchImpl: badToolFetch, ConversationModel: MockConversation }
    );
    assert(
      resBadTool.success === true && sawBadArgError,
      "8. Invalid tool arguments are rejected gracefully without executing"
    );
    assert(
      resBadTool.success === true && sawUnknownToolError,
      "9. Unknown tools are rejected safely"
    );

    // ------------------------------------------------------------------
    // 10. Maximum tool-call enforcement
    // ------------------------------------------------------------------
    const infiniteToolFetch = async () =>
      makeOpenRouterResponse({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "loop_call",
            type: "function",
            function: { name: "getAppHelp", arguments: JSON.stringify({ topic: "search" }) },
          },
        ],
      });

    let maxToolsEnforced = false;
    try {
      await processChatMessage(
        { userId: userA, message: "Loop forever", conversationId: null },
        {
          env: { ...baseEnv, CHATBOT_MAX_TOOL_CALLS: "2" },
          fetchImpl: infiniteToolFetch,
          ConversationModel: MockConversation,
        }
      );
    } catch (err) {
      maxToolsEnforced = err instanceof ChatbotError && err.code === "MAX_TOOL_CALLS_EXCEEDED";
    }
    assert(maxToolsEnforced, "10. Maximum tool-call limit per turn is enforced");

    // ------------------------------------------------------------------
    // 11. OpenRouter timeout handling
    // ------------------------------------------------------------------
    const timeoutFetch = async () => {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    };

    let timeoutHandled = false;
    try {
      await processChatMessage(
        { userId: userA, message: "Hello", conversationId: null },
        { env: baseEnv, fetchImpl: timeoutFetch, ConversationModel: MockConversation }
      );
    } catch (err) {
      timeoutHandled = err instanceof ChatbotError && err.statusCode === 504 && err.code === "OPENROUTER_TIMEOUT";
    }
    assert(timeoutHandled, "11. OpenRouter timeout returns safe 504 ChatbotError");

    // ------------------------------------------------------------------
    // 12. Missing API configuration
    // ------------------------------------------------------------------
    let missingKeyHandled = false;
    try {
      await processChatMessage(
        { userId: userA, message: "Hello", conversationId: null },
        { env: { CHATBOT_MODEL: "test/model" }, ConversationModel: MockConversation }
      );
    } catch (err) {
      missingKeyHandled = err instanceof ChatbotError && err.code === "MISSING_API_KEY";
    }

    let missingModelHandled = false;
    try {
      await processChatMessage(
        { userId: userA, message: "Hello", conversationId: null },
        { env: { OPENROUTER_API_KEY: "key" }, ConversationModel: MockConversation }
      );
    } catch (err) {
      missingModelHandled = err instanceof ChatbotError && err.code === "MISSING_MODEL";
    }
    assert(
      missingKeyHandled && missingModelHandled,
      "12. Missing OPENROUTER_API_KEY or CHATBOT_MODEL returns clear 503 errors"
    );

    // ------------------------------------------------------------------
    // 13. Conversation history retrieval & 14. Conversation archival
    // ------------------------------------------------------------------
    const listDoc = {
      _id: res1.conversationId,
      user: userA,
      title: "I lost my black wallet in Adama",
      status: "active",
      lastMessageAt: new Date(),
    };
    ChatbotConversation.find = () => createQueryStub([listDoc]);
    ChatbotConversation.countDocuments = async () => 1;

    const listRes = createMockRes();
    await getConversations({ user: { _id: userA }, query: { page: "1", limit: "10" } }, listRes);
    assert(
      listRes.statusCode === 200 && listRes.body.total === 1 && listRes.body.conversations.length === 1,
      "13a. GET /conversations returns paginated user conversations"
    );

    ChatbotConversation.findById = (id) => {
      const doc = convoStore.get(String(id)) || null;
      return {
        ...createQueryStub(doc),
        then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
      };
    };

    const detailRes = createMockRes();
    await getConversationById({ user: { _id: userA }, params: { id: res1.conversationId } }, detailRes);
    assert(
      detailRes.statusCode === 200 && detailRes.body.conversation.messages.length === 4,
      "13b. GET /conversations/:id returns full history for owner"
    );

    const forbiddenDetailRes = createMockRes();
    await getConversationById({ user: { _id: userB }, params: { id: res1.conversationId } }, forbiddenDetailRes);
    assert(
      forbiddenDetailRes.statusCode === 403,
      "13c. GET /conversations/:id blocks non-owner with 403"
    );

    const archiveRes = createMockRes();
    await archiveConversation({ user: { _id: userA }, params: { id: res1.conversationId } }, archiveRes);
    assert(
      archiveRes.statusCode === 200 && savedConvo.status === "archived",
      "14. DELETE /conversations/:id archives conversation for owner"
    );

    // ------------------------------------------------------------------
    // 15. Rate limiting
    // ------------------------------------------------------------------
    let rateLimited = false;
    const rateUser = new mongoose.Types.ObjectId().toString();
    for (let i = 1; i <= 21; i++) {
      const rlReq = {
        user: { _id: rateUser },
        ip: "127.0.0.1",
        headers: {},
        app: { get: () => false },
      };
      const rlRes = createMockRes();
      let nextCalled = false;
      await new Promise((resolve) => {
        const origJson = rlRes.json.bind(rlRes);
        const origSend = rlRes.send.bind(rlRes);
        rlRes.json = (payload) => {
          origJson(payload);
          resolve();
          return rlRes;
        };
        rlRes.send = (payload) => {
          origSend(payload);
          resolve();
          return rlRes;
        };
        chatbotMessageLimiter(rlReq, rlRes, () => {
          nextCalled = true;
          resolve();
        });
      });
      if (i === 21 && !nextCalled && rlRes.statusCode === 429) {
        rateLimited = true;
      }
    }
    assert(rateLimited, "15. chatbotMessageLimiter enforces 20 requests per 5 minutes (429 on 21st)");
  } finally {
    Item.find = origItemFind;
    Item.findById = origItemFindById;
    Match.find = origMatchFind;
    ChatbotConversation.find = origConvoFind;
    ChatbotConversation.countDocuments = origConvoCount;
    ChatbotConversation.findById = origConvoFindById;
  }

  console.log(`\n=== Phase 2 Tests Complete: ${passed} Passed, ${failed} Failed ===`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error("Phase 2 test execution error:", err);
  process.exit(1);
});
