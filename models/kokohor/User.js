const mongoose = require("mongoose");

/**
 * Accounts a parent creates for a child start with only an email and a
 * password: the child adds their name after verifying, and has no phone.
 * Those fields are required for everyone else. Covers accounts that are, or
 * once were, parent-managed (graduatedAt is set when controls end).
 */
function requiredUnlessChildAccount() {
  const p = this.parentalProfile || {};
  return !p.guardianId && !p.graduatedAt;
}

const userSchema = new mongoose.Schema(
  {
    /* 👤 BASIC PROFILE INFO */
    firstName: {
      type: String,
      required: requiredUnlessChildAccount,
      trim: true,
    },
    lastName: {
      type: String,
      required: requiredUnlessChildAccount,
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
      required: requiredUnlessChildAccount,
    },
    dateOfBirth: {
      type: String, // Format: dd/mm/yyyy
      required: requiredUnlessChildAccount,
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
    /* 🤖 BOT ACCOUNTS — generated engagement accounts. Flagged so they can be
     * excluded from people search, invites and contact lists, and so the
     * 30-day purge can find and delete every one of them cleanly. */
    isBot: {
      type: Boolean,
      default: false,
      index: true,
    },
    botPersona: {
      type: String,
      default: null,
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
      index: true,
    },
    /* 🚫 SUSPENSION — set by an authorized admin. `status` above is the
     * switch; these record why, by whom, and until when. A null
     * suspendedUntil means indefinite; a date in the past is treated as
     * expired and lifted automatically on the user's next request. */
    suspension: {
      reason: { type: String, default: null },
      suspendedAt: { type: Date, default: null },
      suspendedUntil: { type: Date, default: null },
      suspendedBy: { type: String, default: null },
      liftedAt: { type: Date, default: null },
      liftedBy: { type: String, default: null },
    },
    role: {
      type: String,
      enum: ["user", "admin", "superadmin"],
      default: "user",
    },

    /* 🎁 REFERRALS (utils/kokohor/referrals.js) */
    // This user's own shareable code. Created on first use; sparse + unique.
    referralCode: { type: String, default: undefined, unique: true, sparse: true },
    // Who referred this user (set once, never changed).
    referredBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    referredAt: { type: Date, default: null },
    // Devices this account has used; blocks redeeming your own code on a
    // second account from the same phone.
    deviceIds: { type: [String], default: [], select: false },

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
    /** Personal Notes ask for the passcode unless the user turned this off.
     *  Safety Net always asks; this only affects Notes. */
    notesLockEnabled: { type: Boolean, default: true },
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
      /** Messages sent to a family this user belongs to. */
      familyMessages: {
        type: Boolean,
        default: true,
      },
      /** Comments on this user's posts, and on threads they're part of. */
      postComments: {
        type: Boolean,
        default: true,
      },
      /** Reminders before a scheduled meeting. */
      meetingReminders: {
        type: Boolean,
        default: true,
      },
    },

    /**
     * Families this user has muted. Per-family rather than a single global
     * switch, so a busy family circle can be silenced without losing
     * notifications from the others.
     */
    mutedFamilies: [
      { type: mongoose.Schema.Types.ObjectId, ref: "Family" },
    ],

    /* 👶 PARENTAL CONTROLS
     * Two sides of the same relationship:
     *  - a PARENT carries `managedChildren` + `parentalPin`
     *  - a CHILD carries `parentalProfile.guardianId` + restrictions
     * Enforcement lives in utils/kokohor/parental.js and is applied in the
     * message socket, call setup and family-join paths — not just the UI.
     */
    managedChildren: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

    /** PIN that gates changing controls and leaving view-only mode. */
    parentalPin: {
      hash: { type: String, default: "" }, // bcrypt
      attempts: { type: Number, default: 0 },
      lockedUntil: { type: Date, default: null },
    },

    parentalProfile: {
      guardianId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      /** Whichever the parent supplied; age is derived from DOB when present. */
      childDateOfBirth: { type: Date, default: null },
      childAgeAtSetup: { type: Number, default: null },
      /** Recomputed on login and on every controls read. */
      isMinor: { type: Boolean, default: false },
      /** Set the moment they turn 18 and the account becomes independent. */
      graduatedAt: { type: Date, default: null },
      /** Child finished name + picture after verifying the OTP. */
      onboardingComplete: { type: Boolean, default: false },

      restrictions: {
        blockStrangerMessages: { type: Boolean, default: true },
        blockStrangerCalls: { type: Boolean, default: true },
        inviteOnlyGroups: { type: Boolean, default: true },
        quietHours: {
          enabled: { type: Boolean, default: false },
          // Minutes from local midnight. start > end means the window wraps
          // past midnight (e.g. 21:00 → 07:00), which is the normal case.
          startMinute: { type: Number, default: 21 * 60 },
          endMinute: { type: Number, default: 7 * 60 },
        },
        /** 0 = unlimited. Enforced as a daily budget by the client timer. */
        dailyScreenMinutes: { type: Number, default: 0 },
      },

      /** Always allowed, regardless of the stranger rules above. */
      trustedContacts: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

      /** IANA zone reported by the child's phone, e.g. "Africa/Lagos".
       *  Quiet hours and the daily budget are measured in this zone. */
      timezone: { type: String, default: "" },
      /** Time spent in the app on `day` (YYYY-MM-DD in `timezone`). */
      usage: {
        day: { type: String, default: "" },
        seconds: { type: Number, default: 0 },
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
    // Never ship the parental PIN hash to a client — expose only whether
    // one is set, which is all the UI needs to decide what to prompt for.
    if (ret.parentalPin) {
      ret.parentalPin = { hasPin: !!ret.parentalPin.hash };
    }
    return ret;
  },
});

module.exports = mongoose.model("User", userSchema);
