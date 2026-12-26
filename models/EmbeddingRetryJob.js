import mongoose from "mongoose";

const EmbeddingRetryJobSchema = new mongoose.Schema(
  {
    item: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Item",
      required: true,
      index: true,
    },
    imageUrl: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: ["pending", "processing", "completed", "failed", "cancelled"],
      default: "pending",
      index: true,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      default: 4,
      min: 1,
    },
    nextRetryAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    lastError: {
      type: String,
      default: "",
    },
    completedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

// Prevent duplicate retry jobs for the same (item, imageUrl) pair
EmbeddingRetryJobSchema.index({ item: 1, imageUrl: 1 }, { unique: true });
EmbeddingRetryJobSchema.index({ status: 1, nextRetryAt: 1 });

export default mongoose.model("EmbeddingRetryJob", EmbeddingRetryJobSchema);
