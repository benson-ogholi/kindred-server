// utils/kokohor/noteVaultSync.js
//
// Keeps Personal Notes and Safety Net vaults locked together.
//
// A vault and its notes are ONE piece of content seen from two places:
//
//   SafetyNet (the vault)                PrivateNote (what each person keeps)
//   ─────────────────────                ────────────────────────────────────
//   created / edited by its author  ──►  author's note (role "creator")
//   author edits that note          ──►  vault (while it is still sealed)
//   vault opens (cron)              ──►  one locked note per assigned member
//                                        (role "recipient"), author's note
//                                        becomes locked too
//   vault trashed / restored /      ──►  same on every linked note
//   permanently deleted
//
// Every write goes through here so the two collections cannot drift, and
// every change is pushed to the owner's socket room so the app updates
// without a refetch.
const PrivateNote = require("../../models/kokohor/PrivateNotes");
const SafetyNet = require("../../models/kokohor/SafetyNet");
const { userRoom } = require("../../config/kokohor/socketRooms");

const NOTES_EVENT = "kokohor:notes:changed";
const VAULT_EVENT = "kokohor:safety-net:changed";

const idOf = (v) => String(v?._id || v || "");

function emitNote(io, ownerId, payload) {
  if (!io || !ownerId) return;
  io.to(userRoom(idOf(ownerId))).emit(NOTES_EVENT, payload);
}

function emitVault(io, userIds, payload) {
  if (!io) return;
  const rooms = [...new Set((userIds || []).map(idOf).filter(Boolean))].map(userRoom);
  if (rooms.length) io.to(rooms).emit(VAULT_EVENT, payload);
}

/** Is the author still allowed to change this vault's content? */
const vaultIsLocked = (net) => net.status !== "PENDING" || net.isEditable === false;

const vaultFields = (net) => ({
  title: net.title,
  body: net.description || "",
  imageUrls: net.imageUrls || [],
  audioUrls: net.audioUrls || [],
  videoUrls: net.videoUrls || [],
  documents: net.documents || [],
  sourceType: "safety_net",
  sourceSafetyNetId: net._id,
  sourceFamilyId: net.family,
  triggerDate: net.triggerDate,
  safetyNetStatus: net.status,
  isPrivateOnly: true,
  isDraft: false,
  status: "saved",
});

async function upsertLinkedNote(ownerId, net, extra) {
  const filter = { ownerId, sourceSafetyNetId: net._id };
  const update = { $set: { ownerId, ...vaultFields(net), ...extra } };
  const opts = { upsert: true, new: true, setDefaultsOnInsert: true };
  try {
    return await PrivateNote.findOneAndUpdate(filter, update, opts);
  } catch (err) {
    // Two requests raced on the unique (owner, vault) index: the other one
    // inserted, so this one is just an update.
    if (err?.code === 11000) return PrivateNote.findOneAndUpdate(filter, update, { new: true });
    throw err;
  }
}

/**
 * Safety Net and Personal Notes are two SEPARATE features that share one
 * thing only: the passcode lock in the app. A vault is not a note.
 *
 * The single link between them is the personal vault ("save to my notes",
 * `shareToMe`): that one is, by design, a private note with a release date.
 * A family vault never appears in anyone's Notes — not its author's, not
 * its recipients'. Recipients are told personally and open the vault in
 * Safety Net.
 *
 * So: a personal vault gets (and keeps in step) one linked note; for any
 * other vault this removes linked notes, which also tidies up a vault that
 * was switched from personal to family.
 */
async function syncCreatorNote(io, net) {
  if (!net.shareToMe) {
    await deleteLinkedNotes(io, net);
    return null;
  }
  const note = await upsertLinkedNote(net.createdBy?._id || net.createdBy, net, {
    safetyNetRole: "creator",
    locked: vaultIsLocked(net),
    deletedAt: net.deletedAt || null,
    purgeAfter: net.purgeAfter || null,
  });
  emitNote(io, note.ownerId, { action: "upsert", note });
  return note;
}

/**
 * The vault has opened. Only a personal vault has a note to lock; a family
 * vault is delivered inside Safety Net and creates no notes.
 */
async function lockNotesForRelease(io, net) {
  const note = await syncCreatorNote(io, net);
  return note ? [note] : [];
}

/** Trash / restore every note linked to a vault along with it. */
async function setLinkedNotesTrashed(io, net, { deletedAt, purgeAfter }) {
  await PrivateNote.updateMany({ sourceSafetyNetId: net._id }, { $set: { deletedAt, purgeAfter } });
  const notes = await PrivateNote.find({ sourceSafetyNetId: net._id });
  for (const note of notes) emitNote(io, note.ownerId, { action: "upsert", note });
  return notes;
}

async function deleteLinkedNotes(io, net) {
  const notes = await PrivateNote.find({ sourceSafetyNetId: net._id }).select("_id ownerId");
  await PrivateNote.deleteMany({ sourceSafetyNetId: net._id });
  for (const note of notes) emitNote(io, note.ownerId, { action: "delete", noteId: String(note._id) });
}

/**
 * The author saved their linked note: push the same content into the vault.
 * Returns the updated vault, or null when the note is not the author's
 * editable copy of a sealed vault.
 */
async function syncVaultFromNote(io, note) {
  if (!note?.sourceSafetyNetId || note.safetyNetRole === "recipient" || note.isDraft) return null;
  const net = await SafetyNet.findOne({ _id: note.sourceSafetyNetId, createdBy: note.ownerId });
  if (!net || vaultIsLocked(net)) return null;

  net.title = note.title;
  // The vault requires a description; never blank it from an empty note.
  if (String(note.body || "").trim()) net.description = note.body;
  net.imageUrls = note.imageUrls || [];
  net.audioUrls = note.audioUrls || [];
  net.videoUrls = note.videoUrls || [];
  net.documents = note.documents || [];
  if (note.triggerDate) net.triggerDate = note.triggerDate;
  await net.save();

  emitVault(io, [net.createdBy], { action: "upsert", safetyNetId: String(net._id), familyId: String(net.family) });
  return net;
}

module.exports = {
  NOTES_EVENT,
  VAULT_EVENT,
  emitNote,
  emitVault,
  vaultIsLocked,
  syncCreatorNote,
  lockNotesForRelease,
  setLinkedNotesTrashed,
  deleteLinkedNotes,
  syncVaultFromNote,
};
