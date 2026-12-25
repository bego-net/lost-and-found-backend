import mongoose from "mongoose";
import { resolveNormalizedCategory } from "../utils/categoryCompatibility.js";

const ItemSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true
  },

  description: {
    type: String,
    required: true,
    trim: true
  },

  type: {
    type: String,
    enum: ["lost", "found"],
    required: true,
  },

  // Original category value is preserved untouched for legacy compatibility
  category: {
    type: String,
    required: true,
  },

  // Derived canonical category used for strict matching & indexed pre-filtering
  normalizedCategory: {
    type: String,
    index: true,
    default: null,
  },

  images: {
    type: [String],
    default: [],
  },

  // Excluded from public queries by default; use .select("+imageEmbeddings") internally
  imageEmbeddings: {
    type: [
      {
        imageUrl: { type: String, required: true },
        embedding: { type: [Number], default: [] },
        modelName: { type: String, default: "openai/clip-vit-base-patch32" },
        modelVersion: { type: String, default: "v1" },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    default: [],
    select: false,
  },


  location: {
    type: String,
    required: true,
  },

  // 📍 ADDED — GEO LOCATION COORDINATES
  latitude: {
    type: Number,
    required: false,
  },

  longitude: {
    type: Number,
    required: false,
  },

  dateLostOrFound: {
    type: Date,
    default: Date.now
  },

  status: {
    type: String,
    enum: ["open", "resolved", "lost", "found", "claimed", "returned"],
    default: "open"
  },

  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },

  createdAt: {
    type: Date,
    default: Date.now
  }
});

// Always strip imageEmbeddings when serializing documents to JSON/objects
function stripEmbeddingsTransform(_doc, ret) {
  delete ret.imageEmbeddings;
  return ret;
}

ItemSchema.set("toJSON", { transform: stripEmbeddingsTransform });
ItemSchema.set("toObject", { transform: stripEmbeddingsTransform });

// Keep normalizedCategory synced without modifying the original category field
ItemSchema.pre("save", function (next) {
  if (
    this.isNew ||
    this.isModified("category") ||
    this.isModified("title") ||
    this.isModified("description") ||
    !this.normalizedCategory
  ) {
    this.normalizedCategory = resolveNormalizedCategory({
      category: this.category,
      title: this.title,
      description: this.description,
    });
  }
  next();
});

// Enable text search on title + description
ItemSchema.index({ title: "text", description: "text" });
// Compound indexes for fast matching pre-filtering
ItemSchema.index({ type: 1, status: 1, normalizedCategory: 1 });
ItemSchema.index({ type: 1, status: 1, category: 1 });

export default mongoose.model("Item", ItemSchema);
