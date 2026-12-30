import mongoose from "mongoose";
import Item from "../models/Item.js";
import Match from "../models/Match.js";
import {
  computeHybridMatches,
  sanitizeItemForResponse,
} from "./hybridMatcher.js";
import {
  CANONICAL_CATEGORIES,
  resolveNormalizedCategory,
  buildCategoryPreFilter,
} from "../utils/categoryCompatibility.js";

const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 20;
const MAX_MATCH_LIMIT = 10;
const MAX_TEXT_PARAM_LENGTH = 150;

/**
 * Escape special regular expression characters from untrusted user input.
 */
export function escapeRegex(value = "") {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Normalize and bound a string parameter.
 */
function sanitizeStringParam(value, maxLength = MAX_TEXT_PARAM_LENGTH) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

/**
 * Sanitize an Item document for chatbot responses.
 * Strips imageEmbeddings and any private user fields (email, password, resetToken, etc.).
 */
export function sanitizeItemForChatbot(item) {
  if (!item) return null;

  const clean = sanitizeItemForResponse(item);
  const images = Array.isArray(clean.images)
    ? clean.images.filter((img) => typeof img === "string" && img.length > 0)
    : [];

  let owner = null;
  if (clean.user && typeof clean.user === "object" && clean.user._id) {
    owner = {
      _id: clean.user._id.toString(),
      name: clean.user.name || "User",
      profileImage: clean.user.profileImage || "",
    };
  } else if (clean.user) {
    owner = {
      _id: clean.user.toString(),
    };
  }

  return {
    _id: clean._id ? clean._id.toString() : null,
    title: clean.title || "",
    description: clean.description || "",
    type: clean.type || "",
    category: clean.category || "",
    normalizedCategory: clean.normalizedCategory || null,
    location: clean.location || "",
    latitude: typeof clean.latitude === "number" ? clean.latitude : null,
    longitude: typeof clean.longitude === "number" ? clean.longitude : null,
    dateLostOrFound: clean.dateLostOrFound || null,
    status: clean.status || "open",
    images,
    image: images[0] || null,
    owner,
    createdAt: clean.createdAt || null,
  };
}

/**
 * A. Search Lost & Found items (read-only).
 * Excludes returned items, supports normalizedCategory + regex escaping, and strips private fields.
 */
export async function searchItems(params = {}) {
  const queryText = sanitizeStringParam(params?.query);
  const rawType = sanitizeStringParam(params?.type, 20).toLowerCase();
  const categoryText = sanitizeStringParam(params?.category, 60);
  const locationText = sanitizeStringParam(params?.location, 100);

  const requestedLimit = Number(params?.limit);
  const safeLimit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(Math.floor(requestedLimit), MAX_SEARCH_LIMIT))
    : DEFAULT_SEARCH_LIMIT;

  const mongoQuery = {
    status: { $ne: "returned" },
  };
  const andConditions = [];

  if (rawType === "lost" || rawType === "found") {
    mongoQuery.type = rawType;
  }

  if (queryText) {
    const regex = new RegExp(escapeRegex(queryText), "i");
    andConditions.push({
      $or: [
        { title: regex },
        { description: regex },
        { location: regex },
        { category: regex },
        { normalizedCategory: regex },
      ],
    });
  }

  if (locationText) {
    const locRegex = new RegExp(escapeRegex(locationText), "i");
    andConditions.push({ location: locRegex });
  }

  if (categoryText && categoryText.toLowerCase() !== "all") {
    const normalizedCat = resolveNormalizedCategory({ category: categoryText });
    const rawCatRegex = new RegExp(`^${escapeRegex(categoryText)}$`, "i");
    const preFilter = buildCategoryPreFilter(normalizedCat);
    andConditions.push({
      $or: [{ category: rawCatRegex }, preFilter],
    });
  }

  if (andConditions.length > 0) {
    mongoQuery.$and = andConditions;
  }

  const items = await Item.find(mongoQuery)
    .select("-imageEmbeddings")
    .populate("user", "name profileImage")
    .sort({ createdAt: -1 })
    .limit(safeLimit)
    .lean();

  const sanitized = (Array.isArray(items) ? items : []).map(sanitizeItemForChatbot);

  return {
    items: sanitized,
    count: sanitized.length,
    filters: {
      query: queryText || null,
      type: mongoQuery.type || null,
      category: categoryText || null,
      location: locationText || null,
      limit: safeLimit,
    },
  };
}

/**
 * B. Retrieve sanitized details for a single item (read-only).
 */
export async function getItemDetails(params = {}) {
  const itemId = typeof params === "string" ? params : params?.itemId;
  const trimmedId = sanitizeStringParam(itemId, 64);

  if (!trimmedId || !mongoose.Types.ObjectId.isValid(trimmedId)) {
    return {
      found: false,
      error: "Invalid item ID",
      item: null,
    };
  }

  const item = await Item.findById(trimmedId)
    .select("-imageEmbeddings")
    .populate("user", "name profileImage")
    .lean();

  if (!item) {
    return {
      found: false,
      error: "Item not found",
      item: null,
    };
  }

  return {
    found: true,
    item: sanitizeItemForChatbot(item),
  };
}

/**
 * C. Find similar items using existing Match records and hybridMatcher.js (read-only).
 * Never duplicates cosine similarity logic and gracefully handles missing embeddings.
 */
export async function findSimilarItems(params = {}) {
  const itemId = typeof params === "string" ? params : params?.itemId;
  const trimmedId = sanitizeStringParam(itemId, 64);

  if (!trimmedId || !mongoose.Types.ObjectId.isValid(trimmedId)) {
    return {
      found: false,
      error: "Invalid item ID",
      item: null,
      matches: [],
    };
  }

  try {
    const item = await Item.findById(trimmedId)
      .select("+imageEmbeddings")
      .populate("user", "name profileImage")
      .lean();

    if (!item) {
      return {
        found: false,
        error: "Item not found",
        item: null,
        matches: [],
      };
    }

    const sanitizedSource = sanitizeItemForChatbot(item);

    if (item.status === "returned") {
      return {
        found: true,
        item: sanitizedSource,
        matches: [],
        totalMatches: 0,
        note: "This item has already been marked as returned.",
      };
    }

    const sourceIdStr = item._id.toString();
    const sourceUserIdStr = (item.user?._id || item.user)?.toString() || null;

    // 1. Check persisted Match records first (read-only)
    const storedMatches = await Match.find({ sourceItem: trimmedId })
      .populate({
        path: "targetItem",
        select: "-imageEmbeddings",
        populate: { path: "user", select: "name profileImage" },
      })
      .sort({ overallScore: -1 })
      .limit(MAX_MATCH_LIMIT)
      .lean();

    const validStored = (Array.isArray(storedMatches) ? storedMatches : []).filter((m) => {
      const target = m?.targetItem;
      if (!target) return false;
      if (target.status === "returned") return false;
      if (target._id && target._id.toString() === sourceIdStr) return false;
      if (item.type && target.type && target.type === item.type) return false;
      const targetUserStr = (target.user?._id || target.user)?.toString() || null;
      if (sourceUserIdStr && targetUserStr && targetUserStr === sourceUserIdStr) {
        return false;
      }
      return true;
    });

    if (validStored.length > 0) {
      const formatted = validStored.map((m) => ({
        item: sanitizeItemForChatbot(m.targetItem),
        similarity: m.overallScore,
        scores: {
          overallScore: m.overallScore,
          visionScore: m.visionScore,
          textScore: m.textScore,
          categoryScore: m.categoryScore,
          locationScore: m.locationScore,
          dateScore: m.dateScore,
        },
        matchedAt: m.createdAt || null,
      }));

      return {
        found: true,
        item: sanitizedSource,
        matches: formatted,
        totalMatches: formatted.length,
        source: "stored_matches",
      };
    }

    // 2. Read-only fallback: run computeHybridMatches in-memory without writing to DB
    const oppositeType = item.type === "lost" ? "found" : "lost";
    const targetNormCat = resolveNormalizedCategory(item);
    const categoryFilter = buildCategoryPreFilter(targetNormCat);

    const baseFilter = {
      type: oppositeType,
      status: { $ne: "returned" },
      _id: { $ne: item._id },
    };
    if (sourceUserIdStr) {
      baseFilter.user = { $ne: sourceUserIdStr };
    }

    const candidates = await Item.find({ $and: [baseFilter, categoryFilter] })
      .select(
        "title description type category normalizedCategory images latitude longitude location dateLostOrFound status user createdAt +imageEmbeddings"
      )
      .populate("user", "name profileImage")
      .lean();

    // Normalize item.user to ID string for computeHybridMatches same-user check
    const sourceForMatcher = {
      ...item,
      user: sourceUserIdStr || item.user,
    };
    const candidatesForMatcher = (Array.isArray(candidates) ? candidates : []).map((c) => ({
      ...c,
      user: (c.user?._id || c.user)?.toString() || c.user,
      _populatedUser: c.user,
    }));

    const hybridResults = await computeHybridMatches(sourceForMatcher, candidatesForMatcher);

    const formattedFallback = hybridResults.slice(0, MAX_MATCH_LIMIT).map((res) => {
      const candidateWithUser = {
        ...res.candidate,
        user: res.candidate._populatedUser || res.candidate.user,
      };
      delete candidateWithUser._populatedUser;
      return {
        item: sanitizeItemForChatbot(candidateWithUser),
        similarity: res.scores.overallScore,
        scores: {
          overallScore: res.scores.overallScore,
          visionScore: res.scores.visionScore,
          textScore: res.scores.textScore,
          categoryScore: res.scores.categoryScore,
          locationScore: res.scores.locationScore,
          dateScore: res.scores.dateScore,
        },
        matchedAt: null,
      };
    });

    const hasEmbeddings =
      Array.isArray(item.imageEmbeddings) && item.imageEmbeddings.length > 0;

    return {
      found: true,
      item: sanitizedSource,
      matches: formattedFallback,
      totalMatches: formattedFallback.length,
      source: hasEmbeddings ? "hybrid_in_memory" : "text_metadata_fallback",
    };
  } catch (error) {
    return {
      found: true,
      item: null,
      matches: [],
      totalMatches: 0,
      error: "Matching service is temporarily unavailable.",
      details: error.message,
    };
  }
}

/**
 * D. Structured reporting guidance aligned with Item model & CreateItem.jsx.
 */
export function getReportingGuidance(params = {}) {
  const rawType = sanitizeStringParam(
    typeof params === "string" ? params : params?.type,
    20
  ).toLowerCase();

  const reportType = rawType === "found" ? "found" : "lost";
  const label = reportType === "found" ? "Found Item" : "Lost Item";

  return {
    type: reportType,
    route: "/create",
    requiresAuth: true,
    summary: `To report a ${label.toLowerCase()}, sign in and open the Post Item page (/create).`,
    requiredFields: [
      {
        field: "type",
        label: "Report Type",
        value: reportType,
        notes: 'Select "lost" or "found".',
      },
      {
        field: "title",
        label: "Item Title",
        notes: "Short, clear name (e.g., 'Black Leather Wallet', 'iPhone 14 Pro').",
      },
      {
        field: "description",
        label: "Description",
        notes: "Distinctive details: color, brand, scratches, contents, or identifying marks.",
      },
      {
        field: "category",
        label: "Category",
        allowedValues: [...CANONICAL_CATEGORIES, "other"],
        notes: "Choose the most specific category so AI matching filters accurately.",
      },
      {
        field: "location",
        label: "Location",
        notes: "Neighborhood, building, or landmark where the item was lost or found.",
      },
      {
        field: "latitude & longitude",
        label: "Map Location Pin",
        notes: "Click on the interactive map picker to set coordinates.",
      },
      {
        field: "dateLostOrFound",
        label: reportType === "found" ? "Date Found" : "Date Lost",
        notes: "Date when the item went missing or was found.",
      },
    ],
    optionalFields: [
      {
        field: "images",
        label: "Photos",
        notes: "Up to 5 image files (max 5 MB each). Photos power CLIP visual similarity matching.",
      },
    ],
    afterSubmission: [
      "The item is saved immediately and potential AI matches appear in a popup.",
      "Background CLIP image embedding and hybrid matching run automatically.",
      "Owners of high-confidence matches (>= 70%) receive real-time notifications.",
    ],
  };
}

const APP_HELP_TOPICS = {
  auth: {
    topic: "auth",
    title: "Registration & Login",
    steps: [
      "Create an account at /register with your name, email, and password.",
      "Sign in at /login using your email/password or Google OAuth.",
      "If you forget your password, use /forgot-password to request a reset link.",
    ],
    routes: ["/register", "/login", "/forgot-password"],
  },
  report_lost: {
    topic: "report_lost",
    title: "Reporting a Lost Item",
    steps: [
      "Log in and navigate to /create (Post Item).",
      'Choose type "lost", fill in title, description, category, location, map pin, and dateLostOrFound.',
      "Optionally upload up to 5 photos (max 5 MB each) to enable CLIP visual matching.",
    ],
    routes: ["/create"],
  },
  report_found: {
    topic: "report_found",
    title: "Reporting a Found Item",
    steps: [
      "Log in and navigate to /create (Post Item).",
      'Choose type "found", fill in title, description, category, location, map pin, and dateLostOrFound.',
      "Upload clear photos (up to 5, max 5 MB each) so the owner can verify and match via AI.",
    ],
    routes: ["/create"],
  },
  search: {
    topic: "search",
    title: "Searching Items",
    steps: [
      "Browse active listings at /lost-items, /found-items, or resolved ones at /returned-items.",
      "Use the search bar (/search) or /advanced-search to filter by keywords, type, category, and location.",
    ],
    routes: ["/lost-items", "/found-items", "/returned-items", "/search", "/advanced-search"],
  },
  item_details: {
    topic: "item_details",
    title: "Viewing Item Details & AI Matches",
    steps: [
      "Click any item card to open /item/:id for full description, photos, map location, and status.",
      "View AI-suggested matches for an item at /item/:id/matches.",
    ],
    routes: ["/item/:id", "/item/:id/matches"],
  },
  contact_owner: {
    topic: "contact_owner",
    title: "Contacting Item Owners",
    steps: [
      "Open an item's detail page (/item/:id) while signed in to message the poster.",
      "View and reply to item messages via /chat/:itemId/:userId or /my-items/:itemId/messages.",
      "Real-time message and match alerts appear in the Notification Bell and /notifications.",
    ],
    routes: ["/item/:id", "/my-items", "/notifications"],
  },
  claim_resolve: {
    topic: "claim_resolve",
    title: "Claiming or Resolving Items",
    steps: [
      "Signed-in users can initiate a claim on an item from its detail page.",
      "The item owner (or an admin) can mark an item as returned once handed back.",
      "Owners can confirm receipt to mark the item as returned, removing it from active matching.",
    ],
    routes: ["/item/:id", "/my-items", "/returned-items"],
  },
};

/**
 * E. Deterministic application help covering supported Lost & Found workflows.
 */
export function getAppHelp(params = {}) {
  const rawTopic = sanitizeStringParam(
    typeof params === "string" ? params : params?.topic,
    60
  ).toLowerCase();

  const aliasMap = {
    login: "auth",
    register: "auth",
    signup: "auth",
    password: "auth",
    auth: "auth",
    lost: "report_lost",
    report_lost: "report_lost",
    found: "report_found",
    report_found: "report_found",
    search: "search",
    filter: "search",
    details: "item_details",
    item: "item_details",
    item_details: "item_details",
    matches: "item_details",
    contact: "contact_owner",
    message: "contact_owner",
    chat: "contact_owner",
    contact_owner: "contact_owner",
    claim: "claim_resolve",
    return: "claim_resolve",
    resolve: "claim_resolve",
    claim_resolve: "claim_resolve",
  };

  const resolvedKey = aliasMap[rawTopic];
  if (resolvedKey && APP_HELP_TOPICS[resolvedKey]) {
    return APP_HELP_TOPICS[resolvedKey];
  }

  return {
    topic: "general",
    title: "FoundLost Application Guide",
    availableTopics: Object.keys(APP_HELP_TOPICS),
    summary:
      "You can register/log in, report lost or found items with photos and map pins, search active listings, view AI match suggestions, message item posters, and mark items as claimed or returned.",
    topics: APP_HELP_TOPICS,
  };
}
