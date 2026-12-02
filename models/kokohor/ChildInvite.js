const mongoose = require("mongoose");

/**
 * A pending child onboarding: the parent supplies the child's email and age,
 * we email an OTP, and the child verifies it to claim/create their account.
 *
 * Kept separate from the generic Otp model because this carries the
 * guardian link and the age the parent entered, which must survive until
 * the child actually verifies.
 */
const ChildInviteSchema = new mongoose.Schema(
  {
    guardianId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    email: { type: String, required: true, lowercase: true, trim: true },
    otp: { type: String, required: true }, // bcrypt hash — never the plain code
    childDateOfBirth: { type: Date, default: null },
    childAgeAtSetup: { type: Number, default: null },
    firstName: { type: String, default: "" },

    attempts: { type: Number, default: 0 },
    consumedAt: { type: Date, default: null },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

// Mongo removes the document once expiresAt passes.
ChildInviteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
ChildInviteSchema.index({ email: 1, guardianId: 1 });

module.exports =
  mongoose.models.ChildInvite || mongoose.model("ChildInvite", ChildInviteSchema);
