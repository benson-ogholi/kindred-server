const mongoose = require("mongoose");
const Family = require("../../models/kokohor/Family");
const FamilyMember = require("../../models/kokohor/FamilyMember");

/**
 * Family-membership / visibility authorization for the Unified Content
 * router. `protect` (authMiddleware.js) must already have run and set
 * req.user.
 */

// --- shared helpers -------------------------------------------------------

/**
 * `Family.owner`/`Family.members` are schema'd as arrays, but some older
 * documents in the database were written back when `owner` was a single
 * ObjectId, so `.lean()` can hand back either shape. Normalize to an array
 * so `.map()` never blows up on legacy data.
 */
function toIdArray(value) {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

async function isFamilyMember(userId, familyId) {
  const family = await Family.findById(familyId).select("owner members").lean();
  if (!family) return false;
  // Membership is the members list. An owner who left or was removed is
  // no longer in it and must lose access, even if the owner list still
  // names them.
  const members = toIdArray(family.members).map((id) => id.toString());
  return members.includes(userId.toString());
}

async function getMembership(userId, familyId) {
  return FamilyMember.findOne({ family: familyId, user: userId });
}

/**
 * Middleware factory: requires the authenticated user to belong to
 * req.params[familyIdParam] (defaults to "familyId").
 */
const requireFamilyMember = (familyIdParam = "familyId") => async (req, res, next) => {
  try {
    const familyId = req.params[familyIdParam];
    if (!familyId) {
      return res.status(400).json({ message: `Missing ${familyIdParam} param` });
    }
    const member = await isFamilyMember(req.user._id, familyId);
    if (!member) {
      return res.status(403).json({ message: "Not a member of this family" });
    }
    next();
  } catch (err) {
    console.error("[familyAccess] requireFamilyMember error:", err);
    res.status(500).json({ message: "Family membership check failed" });
  }
};

/**
 * What a member of a family may do when nobody has restricted them.
 *
 * Membership itself lives in Family.members. A FamilyMember document only
 * exists for people an owner has opened in "Manage member" — and it is
 * created with every right set to `false`. The rights check used to read
 * that literally, so:
 *   - a member with no FamilyMember document was told "Not an active member
 *     of this family", and
 *   - a member with an untouched (all-false) document was told
 *     "Missing required right: canPostNews".
 * Either way only owners could publish News (or polls, suggestions and
 * donations) — while Tasks, which have no right attached, worked for all.
 *
 * Everyday rights are therefore ON by default and only OFF when an owner
 * deliberately restricted that member; management rights stay OFF by default.
 */
const DEFAULT_MEMBER_RIGHTS = {
  canPostNews: true,
  canCreatePolls: true,
  canPostSuggestions: true,
  canParticipateInPolls: true,
  canMakeDonations: true,
  canCommentInteract: true,
  canInvite: false,
  canManageMembers: false,
  canDeleteAnyContent: false,
  isAdmin: false,
  isModerator: false,
};
const EVERYDAY_RIGHTS = Object.keys(DEFAULT_MEMBER_RIGHTS).filter((k) => DEFAULT_MEMBER_RIGHTS[k]);

/**
 * Has an owner actually set this member's rights? New documents say so with
 * `rightsCustomized`. Older ones are judged by their content: every everyday
 * right still `false` is the untouched template, not a decision.
 */
function rightsWereCustomized(member) {
  if (!member) return false;
  if (member.rightsCustomized === true) return true;
  if (member.rightsCustomized === false) return false;
  if (member.restrictionReason && String(member.restrictionReason).trim()) return true;
  const get = (k) => (member.rights?.get ? member.rights.get(k) : member.rights?.[k]);
  return EVERYDAY_RIGHTS.some((k) => get(k) === true);
}

/** The rights that really apply to a member (owner → everything). */
function effectiveRights(member, { isOwner = false } = {}) {
  const out = {};
  const customized = rightsWereCustomized(member);
  const get = (k) => (member?.rights?.get ? member.rights.get(k) : member?.rights?.[k]);
  for (const key of Object.keys(DEFAULT_MEMBER_RIGHTS)) {
    if (isOwner) out[key] = true;
    else if (customized || !DEFAULT_MEMBER_RIGHTS[key]) out[key] = get(key) ?? DEFAULT_MEMBER_RIGHTS[key];
    else out[key] = true;
  }
  return out;
}

const RIGHT_LABELS = {
  canPostNews: "post news",
  canCreatePolls: "create polls",
  canPostSuggestions: "post suggestions",
  canMakeDonations: "start donations",
  canParticipateInPolls: "vote in polls",
  canCommentInteract: "comment",
};

/**
 * Middleware factory: requires the specific FamilyMember.rights[rightKey]
 * (or ownership, which implicitly has every right) before continuing.
 * Reads familyId from req.params[familyIdParam] or, failing that, from
 * req.body.familyId.
 */
const requireFamilyRight = (rightKey, familyIdParam = "familyId") => async (req, res, next) => {
  try {
    const familyId = req.params[familyIdParam] || req.body.familyId;
    if (!familyId) {
      return res.status(400).json({ message: "familyId is required" });
    }

    if (!mongoose.isValidObjectId(familyId)) {
      return res.status(400).json({ message: "That family id isn't valid." });
    }
    const family = await Family.findById(familyId).select("owner members suspendedMembers familyName").lean();
    if (!family) return res.status(404).json({ message: "Family not found" });

    const uid = req.user._id.toString();
    const isOwner = toIdArray(family.owner).map((id) => id.toString()).includes(uid);
    if (isOwner) return next(); // owners have every right implicitly

    // Membership is Family.members — NOT the existence of a FamilyMember row.
    const isMember = toIdArray(family.members).map((id) => id.toString()).includes(uid);
    if (!isMember) {
      return res.status(403).json({ code: "NOT_A_MEMBER", message: `You're not a member of ${family.familyName || "this family"}.` });
    }
    const suspended = toIdArray(family.suspendedMembers).map((id) => id.toString()).includes(uid);
    const member = await getMembership(req.user._id, familyId);
    if (suspended || (member && member.status !== "active")) {
      return res.status(403).json({
        code: "MEMBER_SUSPENDED",
        message: `Your membership of ${family.familyName || "this family"} is suspended, so you can't post there.`,
      });
    }

    if (!effectiveRights(member)[rightKey]) {
      return res.status(403).json({
        code: "RIGHT_RESTRICTED",
        right: rightKey,
        message: `An admin of ${family.familyName || "this family"} has turned off your permission to ${RIGHT_LABELS[rightKey] || rightKey}.`,
      });
    }
    next();
  } catch (err) {
    console.error("[familyAccess] requireFamilyRight error:", err);
    res.status(500).json({ message: "Family rights check failed" });
  }
};

/**
 * Checks whether req.user may READ a given UnifiedContent item, given its
 * visibility / family / familyGroupIds. Returns a boolean (no response
 * side-effects) so controllers can use it both for single-doc checks and to
 * build Mongo query filters.
 */
async function canViewContent(userId, content) {
  // A "message yourself" item (type: "message", meta.toSelf: true) is only
  // ever viewable by its own author — checked first, ahead of the normal
  // visibility rules below, so a family member can't view another member's
  // private note just by guessing/requesting its id directly.
  if (content.meta?.toSelf === true) {
    const authorId = (content.author?._id || content.author || "").toString();
    return authorId === userId.toString();
  }

  // @mentioned directly in the post, or in one of its comments — always
  // allowed through, regardless of visibility, same as being invited in.
  const uidStr = userId.toString();
  const postMentions = (content.mentions || []).map((id) => (id?._id || id).toString());
  if (postMentions.includes(uidStr)) return true;
  const commentMentions = (content.comments || []).some((c) =>
    (c.mentions || []).map((id) => (id?._id || id).toString()).includes(uidStr)
  );
  if (commentMentions) return true;

  // Restricted-audience system item (see utils/kokohor/familyActivity.js).
  if (Array.isArray(content.meta?.audience) && content.meta.audience.length) {
    const authorId = (content.author?._id || content.author || "").toString();
    const uid = userId.toString();
    if (authorId !== uid && !content.meta.audience.map(String).includes(uid)) return false;
  }

  if (content.visibility === "public") return true;

  if (content.visibility === "family") {
    return isFamilyMember(userId, content.family);
  }

  if (content.visibility === "family_group") {
    const ids = (content.familyGroupIds || []).map((id) => id.toString());
    if (!ids.includes(content.family.toString())) ids.push(content.family.toString());
    for (const fid of ids) {
      // eslint-disable-next-line no-await-in-loop
      if (await isFamilyMember(userId, fid)) return true;
    }
    return false;
  }

  return false;
}

/**
 * Builds the Mongo filter fragment for "everything this user is allowed to
 * see", given the list of family ids they belong to (owner or member).
 */
function visibilityFilterForFamilies(memberFamilyIds) {
  const ids = memberFamilyIds.map((id) => id.toString());
  return {
    $or: [
      { visibility: "public" },
      { visibility: "family", family: { $in: ids } },
      { visibility: "family_group", familyGroupIds: { $in: ids } },
    ],
  };
}

/** All family ids (as strings) a user owns or belongs to. */
async function getUserFamilyIds(userId) {
  const families = await Family.find({
    $or: [{ owner: userId }, { members: userId }],
  })
    .select("_id")
    .lean();
  return families.map((f) => f._id.toString());
}

module.exports = {
  isFamilyMember,
  getMembership,
  requireFamilyMember,
  requireFamilyRight,
  effectiveRights,
  DEFAULT_MEMBER_RIGHTS,
  canViewContent,
  visibilityFilterForFamilies,
  getUserFamilyIds,
};
