const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    /* 👤 BASIC PROFILE INFO */
    firstName: {
      type: String,
      required: true,
      trim: true,
    },
    lastName: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    phone: {
      type: String,
      required: true,
    },
    dateOfBirth: {
      type: String, // Format: dd/mm/yyyy
      required: true,
    },
    bio: {
      type: String,
      maxlength: 300,
      default: "",
    },
    profilePicture: {
      type: String,
      default: null, // Backblaze B2 or Cloudinary URL
    },
    /* 🧑‍🎨 CHARACTER AVATAR — shown everywhere profilePicture is empty.
     * Randomly assigned at signup, customizable afterwards from the app. */
    avatarConfig: {
      style: { type: String, enum: ["male", "female", "kid", "teen"], default: "male" },
      skinTone: { type: String, default: "#C68642" },
      backgroundColor: { type: String, default: "#FFE08A" },
      hairstyle: {
        type: String,
        enum: [
          "afro", "afroPuffs", "fade", "buzzCut", "braids", "cornrows", "locs",
          "curls", "wavy", "straight", "ponytail", "bun", "bob", "long", "mohawk",
        ],
        default: "fade",
      },
      hairColor: { type: String, default: "#2B2B2B" },
      glasses: { type: String, enum: ["none", "round", "square", "sunglasses"], default: "none" },
      headwear: {
        type: String,
        enum: ["none", "cap", "beanie", "headband", "headwrap", "graduationCap"],
        default: "none",
      },
      extra: {
        type: String,
        enum: ["none", "headphones", "earrings", "hairBow", "starClips", "freckles"],
        default: "none",
      },
      outfit: {
        type: String,
        enum: ["tshirt", "hoodie", "schoolUniform", "sweater", "kaftan"],
        default: "tshirt",
      },
      outfitColor: { type: String, default: "#4A90D9" },
      expression: { type: String, enum: ["smile", "bigGrin", "calm", "wink"], default: "smile" },
    },
    password: {
      type: String,
      required: true,
    },
    deviceID: {
      type: String,
      required: false,
    },
    platform: {
      type: String,
      enum: ["ios", "android", "others"],
    },
    /* 🛡️ ACCOUNT STATUS & SECURITY */
    // Email/OTP verification at signup — gates login (auth/login checks
    // this). NOT the identity/trust "verified" badge below.
    isVerified: {
      type: Boolean,
      default: false,
    },
    /* ✅ IDENTITY / TRUST VERIFICATION (the profile badge, distinct from
     * the email-verification `isVerified` above) */
    verificationStatus: {
      type: String,
      enum: ["unverified", "pending", "verified", "rejected"],
      default: "unverified",
      index: true,
    },
    verificationNote: { type: String, default: "" }, // applicant's own statement
    verificationSubmittedAt: { type: Date, default: null },
    verificationReviewedAt: { type: Date, default: null },
    verificationRejectReason: { type: String, default: "" },
    // Shown badge is a UI choice on top of being verified — lets a verified
    // user hide it without losing verified status. Default visible.
    verificationBadgeVisible: { type: Boolean, default: true },
    // Device used on the most recent successful login (for "last seen on").
    lastLoginDevice: { type: String, default: "" },
    lastLoginAt: { type: Date, default: null },
    isOncall: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: ["active", "suspended"],
      default: "active",
    },
    role: {
      type: String,
      enum: ["user", "admin", "superadmin"],
      default: "user",
    },

    /* 📲 REAL-TIME & NOTIFICATIONS */
    expoPushToken: {
      type: String,
      default: null,
      index: true,
    },
    voipPushToken: {
      type: String,
      default: null,
      index: true,
    },
    // Platform of the device that owns expoPushToken ("ios" | "android").
    // Decides how incoming-call pushes are sent (services/kokohor/pushService.js).
    pushPlatform: {
      type: String,
      enum: ["ios", "android", null],
      default: null,
    },
    isOnline: {
      type: Boolean,
      default: false,
    },
    socketId: {
      type: String,
      default: null,
    },
    passcode: {
      type: String,
      default: "",
    },
    securityQuestion: {
      type: String,
      default: null,
    },
    securityAnswer: {
      type: String,
      default: null,
    },
    passcodeAttempts: { type: Number, default: 0 },
    passcodeLockedUntil: { type: Date, default: null },
    requiresSecurityQuestion: { type: Boolean, default: false },
    /* 🔐 PRIVACY & SHARING PREFERENCES */
    privacySettings: {
      showNameInDonations: {
        type: Boolean,
        default: true,
      },
      showContactDetailsToFamily: {
        type: Boolean,
        default: true,
      },
    },

    /* 🔔 NOTIFICATION PREFERENCES */
    notificationPreferences: {
      push: {
        enabled: { type: Boolean, default: true },
      },
      email: {
        enabled: { type: Boolean, default: true },
      },
      sms: {
        enabled: { type: Boolean, default: false },
      },
      donationNotifications: {
        type: Boolean,
        default: true,
      },
      withdrawalNotifications: {
        type: Boolean,
        default: true,
      },
    },

    /* 🚫 BLOCK & SNOOZE (see utils/kokohor/moderation.js) */
    // Blocked users: their content is hidden from me, they can't message or
    // call me, and I get no notifications from them.
    blockedUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    // Blocked families: hidden from my feeds, no notifications or calls.
    blockedFamilies: [{ type: mongoose.Schema.Types.ObjectId, ref: "Family" }],
    // Snoozed users/families: notifications and call ringing are muted
    // until `until` (content stays visible).
    snoozes: [
      {
        _id: false,
        targetType: { type: String, enum: ["user", "family"], required: true },
        target: { type: mongoose.Schema.Types.ObjectId, required: true },
        until: { type: Date, required: true },
      },
    ],
    // Statuses/Stories from these users/families no longer show in my
    // active status bar — independent of blocking (content elsewhere from
    // them still shows) and of snoozing (that's notifications, not stories).
    mutedStatusUsers: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    mutedStatusFamilies: [{ type: mongoose.Schema.Types.ObjectId, ref: "Family" }],

    /* 📌 CHAT ORGANIZATION */
    // 1-1 roomUuids or family _ids, pinned to the top of Inbox/Families.
    // Capped at 3 — enforced in routes/kokohor/userRoutes.js, not here.
    pinnedChats: [{ type: String }],
    // Users marked as Favorites (separate from pinning).
    favoriteUserIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

    /* 🔒 CHAT LOCK (separate from the app-opening `passcode` above) */
    chatLock: {
      passcode: { type: String, default: "" }, // bcrypt hash
      mode: { type: String, enum: ["all", "specific"], default: "all" },
      // roomUuids / family _ids that need the passcode when mode === "specific".
      lockedChatIds: [{ type: String }],
      attempts: { type: Number, default: 0 },
      lockedUntil: { type: Date, default: null },
    },

    /* 📂 RELATIONAL DATA (Heritage & Sanctuary) */
    savedFamilies: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Family",
      },
    ],
  },
  {
    timestamps: true,
  }
);

userSchema.set("toJSON", {
  transform: (doc, ret) => {
    if (ret.status === "suspended") {
      ret.savedFamilies = [];
    }
    delete ret.password;
    delete ret.__v;
    if (ret.chatLock) {
      ret.chatLock.hasPasscode = !!ret.chatLock.passcode;
      delete ret.chatLock.passcode;
    }
    return ret;
  },
});

module.exports = mongoose.model("User", userSchema);
