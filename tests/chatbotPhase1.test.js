import mongoose from "mongoose";
import ChatbotConversation, {
  MAX_CHATBOT_MESSAGES,
  CHATBOT_CONTEXT_WINDOW,
} from "../models/ChatbotConversation.js";
import Item from "../models/Item.js";
import Match from "../models/Match.js";
import {
  searchItems,
  getItemDetails,
  findSimilarItems,
  getReportingGuidance,
  getAppHelp,
  escapeRegex,
  sanitizeItemForChatbot,
} from "../services/chatbotTools.js";

/**
 * Create a chainable Mongoose-like query stub for unit testing without touching MongoDB.
 */
function createQueryStub(resolveValue) {
  const chain = {
    _calls: [],
    select(arg) {
      this._calls.push(["select", arg]);
      return this;
    },
    populate(arg1, arg2) {
      this._calls.push(["populate", arg1, arg2]);
      return this;
    },
    sort(arg) {
      this._calls.push(["sort", arg]);
      return this;
    },
    limit(arg) {
      this._calls.push(["limit", arg]);
      return this;
    },
    lean() {
      this._calls.push(["lean"]);
      return Promise.resolve(
        typeof resolveValue === "function" ? resolveValue(this._calls) : resolveValue
      );
    },
  };
  return chain;
}

/**
 * Minimal in-memory MongoDB query evaluator for isolated test fixtures.
 */
function matchesFilter(doc, filter = {}) {
  for (const [key, val] of Object.entries(filter)) {
    if (key === "$and") {
      if (!val.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === "$or") {
      if (!val.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const docVal = doc[key];
    if (val && typeof val === "object" && !(val instanceof RegExp) && !(val instanceof mongoose.Types.ObjectId)) {
      if ("$ne" in val) {
        if (String(docVal) === String(val.$ne)) return false;
      }
      if ("$in" in val) {
        if (!val.$in.map(String).includes(String(docVal))) return false;
      }
    } else if (val instanceof RegExp) {
      if (!val.test(String(docVal || ""))) return false;
    } else {
      if (String(docVal) !== String(val)) return false;
    }
  }
  return true;
}

async function runTests() {
  console.log("=== Starting Phase 1 AI Chatbot Model & Tools Tests ===");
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

  // ------------------------------------------------------------------
  // 1. ChatbotConversation Model Schema & Retention Tests
  // ------------------------------------------------------------------
  assert(
    ChatbotConversation.modelName === "ChatbotConversation",
    "ChatbotConversation uses a separate model name (does not collide with Conversation/Message)"
  );

  const indexes = ChatbotConversation.schema.indexes();
  const hasUserLastMsgIndex = indexes.some(
    ([fields]) => fields.user === 1 && fields.lastMessageAt === -1
  );
  assert(hasUserLastMsgIndex, "ChatbotConversation defines compound index { user: 1, lastMessageAt: -1 }");

  const userId = new mongoose.Types.ObjectId();
  const sampleItemId = new mongoose.Types.ObjectId();
  const convo = new ChatbotConversation({
    user: userId,
    title: "Lost Wallet Search",
    status: "active",
  });

  for (let i = 1; i <= MAX_CHATBOT_MESSAGES + 10; i++) {
    convo.appendMessage({
      role: i % 2 === 1 ? "user" : "assistant",
      content: `Message #${i}`,
      attachedItems:
        i === MAX_CHATBOT_MESSAGES + 10
          ? [
              {
                itemId: sampleItemId,
                title: "Black Wallet",
                type: "found",
                category: "wallet",
                location: "Central Library",
                image: "/uploads/wallet.jpg",
                similarity: 88,
              },
            ]
          : [],
      toolsUsed: i % 2 === 0 ? ["searchItems"] : [],
    });
  }

  assert(
    convo.messages.length === MAX_CHATBOT_MESSAGES,
    `Message retention cap enforces max ${MAX_CHATBOT_MESSAGES} messages`
  );
  assert(
    convo.messages[0].content === "Message #11" &&
      convo.messages[convo.messages.length - 1].content === `Message #${MAX_CHATBOT_MESSAGES + 10}`,
    "Message retention keeps the most recent turns"
  );
  assert(
    convo.getRecentMessages().length === CHATBOT_CONTEXT_WINDOW,
    `getRecentMessages() returns bounded window of ${CHATBOT_CONTEXT_WINDOW} turns`
  );
  assert(
    convo.validateSync() === undefined,
    "ChatbotConversation document passes Mongoose schema validation"
  );

  // ------------------------------------------------------------------
  // 2. Isolated Test Fixtures for chatbotTools.js
  // ------------------------------------------------------------------
  const userA = new mongoose.Types.ObjectId();
  const userB = new mongoose.Types.ObjectId();
  const lostWalletId = new mongoose.Types.ObjectId();
  const foundWalletId = new mongoose.Types.ObjectId();
  const foundHeadsetId = new mongoose.Types.ObjectId();
  const returnedPhoneId = new mongoose.Types.ObjectId();
  const missingItemId = new mongoose.Types.ObjectId();

  const mockItems = [
    {
      _id: lostWalletId,
      title: "Black Leather Wallet",
      description: "Lost near Main Gate with ID card inside",
      type: "lost",
      category: "wallet",
      normalizedCategory: "wallet",
      location: "Main Gate (North)",
      latitude: 30.0444,
      longitude: 31.2357,
      dateLostOrFound: new Date("2026-12-20"),
      status: "open",
      images: ["/uploads/lost-wallet.jpg"],
      imageEmbeddings: [{ imageUrl: "/uploads/lost-wallet.jpg", embedding: [1, 0, 0, 0] }],
      user: {
        _id: userA,
        name: "Alice",
        email: "alice@secret.example",
        password: "hashed_password_secret",
        resetToken: "secret_reset_token",
        googleId: "google_secret_id",
        profileImage: "/uploads/profile/alice.jpg",
      },
      createdAt: new Date("2026-12-20"),
    },
    {
      _id: foundWalletId,
      title: "Dark Leather Wallet Found",
      description: "Found a black leather wallet by Main Gate",
      type: "found",
      category: "wallet",
      normalizedCategory: "wallet",
      location: "Main Gate (North)",
      latitude: 30.0445,
      longitude: 31.2358,
      dateLostOrFound: new Date("2026-12-21"),
      status: "open",
      images: ["/uploads/found-wallet.jpg"],
      imageEmbeddings: [{ imageUrl: "/uploads/found-wallet.jpg", embedding: [0.98, 0.1, 0, 0] }],
      user: {
        _id: userB,
        name: "Bob",
        email: "bob@secret.example",
        password: "bob_hashed_password",
        profileImage: "/uploads/profile/bob.jpg",
      },
      createdAt: new Date("2026-12-21"),
    },
    {
      _id: foundHeadsetId,
      title: "White Wireless Earbuds",
      description: "Found white earbuds in charging case",
      type: "found",
      category: "electronics",
      normalizedCategory: "headset",
      location: "Library Floor 2",
      dateLostOrFound: new Date("2026-12-22"),
      status: "open",
      images: [],
      imageEmbeddings: [],
      user: {
        _id: userB,
        name: "Bob",
        email: "bob@secret.example",
        profileImage: "",
      },
      createdAt: new Date("2026-12-22"),
    },
    {
      _id: returnedPhoneId,
      title: "Returned iPhone 14",
      description: "Already returned to owner",
      type: "found",
      category: "phone",
      normalizedCategory: "phone",
      location: "Main Gate (North)",
      status: "returned",
      images: [],
      imageEmbeddings: [],
      user: {
        _id: userB,
        name: "Bob",
        email: "bob@secret.example",
      },
      createdAt: new Date("2026-12-19"),
    },
  ];

  // Save original Mongoose methods and restore in finally
  const origItemFind = Item.find;
  const origItemFindById = Item.findById;
  const origMatchFind = Match.find;

  try {
    Item.find = (filter = {}) => {
      const matched = mockItems.filter((doc) => matchesFilter(doc, filter));
      return createQueryStub(matched);
    };

    Item.findById = (id) => {
      const found = mockItems.find((doc) => String(doc._id) === String(id)) || null;
      return createQueryStub(found);
    };

    Match.find = () => createQueryStub([]);

    // Test 1: Lost-item searching
    const lostRes = await searchItems({ type: "lost", query: "wallet" });
    assert(
      lostRes.count === 1 && lostRes.items[0]._id === lostWalletId.toString(),
      "searchItems finds matching lost items"
    );

    // Test 2: Found-item searching
    const foundRes = await searchItems({ type: "found", query: "wallet" });
    assert(
      foundRes.count === 1 && foundRes.items[0]._id === foundWalletId.toString(),
      "searchItems finds matching found items"
    );

    // Test 3: Category filtering (alias "earpods" -> normalized "headset")
    const catRes = await searchItems({ category: "earpods" });
    assert(
      catRes.count === 1 && catRes.items[0]._id === foundHeadsetId.toString(),
      "searchItems supports category filtering via normalizedCategory/aliases"
    );

    // Test 4: Location filtering with regex special characters
    assert(escapeRegex("Gate (North)+") === "Gate \\(North\\)\\+", "escapeRegex escapes special regex chars");
    const locRes = await searchItems({ location: "Main Gate (North)" });
    assert(
      locRes.count === 2 && locRes.items.every((i) => i.location.includes("Main Gate")),
      "searchItems filters by location safely with escaped regex"
    );

    // Test 5: Exclusion of returned items
    const phoneRes = await searchItems({ query: "iPhone" });
    assert(
      phoneRes.count === 0,
      "searchItems excludes items with status 'returned'"
    );

    // Test 6: Invalid item IDs
    const invalidDetail = await getItemDetails({ itemId: "not-a-valid-objectid" });
    assert(
      invalidDetail.found === false && invalidDetail.item === null && /Invalid/i.test(invalidDetail.error),
      "getItemDetails rejects invalid ObjectId safely"
    );
    const invalidSimilar = await findSimilarItems({ itemId: "12345" });
    assert(
      invalidSimilar.found === false && invalidSimilar.matches.length === 0 && /Invalid/i.test(invalidSimilar.error),
      "findSimilarItems rejects invalid ObjectId safely"
    );

    // Test 7: Missing item records
    const missingDetail = await getItemDetails({ itemId: missingItemId.toString() });
    assert(
      missingDetail.found === false && missingDetail.item === null && /not found/i.test(missingDetail.error),
      "getItemDetails handles missing item records gracefully"
    );
    const missingSimilar = await findSimilarItems({ itemId: missingItemId.toString() });
    assert(
      missingSimilar.found === false && missingSimilar.matches.length === 0 && /not found/i.test(missingSimilar.error),
      "findSimilarItems handles missing item records gracefully"
    );

    // Test 8: Similar-item matching reuse (in-memory hybridMatcher fallback + stored Match path)
    const simFallbackRes = await findSimilarItems({ itemId: lostWalletId.toString() });
    assert(
      simFallbackRes.found === true &&
        simFallbackRes.matches.length === 1 &&
        simFallbackRes.matches[0].item._id === foundWalletId.toString() &&
        simFallbackRes.matches[0].similarity >= 70 &&
        simFallbackRes.source === "hybrid_in_memory",
      "findSimilarItems reuses hybridMatcher.js when no stored Match records exist"
    );

    // Missing embeddings graceful fallback (foundHeadsetId has no embeddings)
    const noEmbRes = await findSimilarItems({ itemId: foundHeadsetId.toString() });
    assert(
      noEmbRes.found === true && Array.isArray(noEmbRes.matches) && noEmbRes.source === "text_metadata_fallback",
      "findSimilarItems handles items without embeddings gracefully"
    );

    // Stored Match reuse
    Match.find = () =>
      createQueryStub([
        {
          _id: new mongoose.Types.ObjectId(),
          sourceItem: lostWalletId,
          targetItem: mockItems[1],
          overallScore: 91,
          visionScore: 95,
          textScore: 85,
          categoryScore: 100,
          locationScore: 99,
          dateScore: 97,
          createdAt: new Date(),
        },
      ]);
    const storedMatchRes = await findSimilarItems({ itemId: lostWalletId.toString() });
    assert(
      storedMatchRes.found === true &&
        storedMatchRes.source === "stored_matches" &&
        storedMatchRes.matches[0].similarity === 91,
      "findSimilarItems reuses persisted Match records when available"
    );

    // Test 9: Sanitization of private information
    const detailRes = await getItemDetails({ itemId: lostWalletId.toString() });
    const sanitized = detailRes.item;
    const rawSanitized = sanitizeItemForChatbot(mockItems[0]);
    const hasNoPrivateFields =
      !("imageEmbeddings" in sanitized) &&
      !("imageEmbeddings" in rawSanitized) &&
      sanitized.owner &&
      !("email" in sanitized.owner) &&
      !("password" in sanitized.owner) &&
      !("resetToken" in sanitized.owner) &&
      !("googleId" in sanitized.owner) &&
      sanitized.owner.name === "Alice";
    assert(
      hasNoPrivateFields,
      "Sanitization strips imageEmbeddings and private user fields (email, password, resetToken, googleId)"
    );

    // Test 10: Reporting guidance & App help
    const lostGuide = getReportingGuidance({ type: "lost" });
    const foundGuide = getReportingGuidance({ type: "found" });
    assert(
      lostGuide.route === "/create" &&
        lostGuide.type === "lost" &&
        lostGuide.requiredFields.some((f) => f.field === "latitude & longitude") &&
        foundGuide.type === "found",
      "getReportingGuidance returns accurate structured guidance for lost and found items"
    );

    const authHelp = getAppHelp({ topic: "login" });
    const generalHelp = getAppHelp({});
    assert(
      authHelp.topic === "auth" &&
        authHelp.routes.includes("/login") &&
        generalHelp.topic === "general" &&
        Array.isArray(generalHelp.availableTopics),
      "getAppHelp returns deterministic guidance for specific and general topics"
    );
  } finally {
    Item.find = origItemFind;
    Item.findById = origItemFindById;
    Match.find = origMatchFind;
  }

  console.log(`\n=== Phase 1 Tests Complete: ${passed} Passed, ${failed} Failed ===`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error("Test execution error:", err);
  process.exit(1);
});
