// One-off tidy-up for Safety Net ↔ Personal Notes.
//
// Safety Net and Personal Notes are separate features (they only share the
// passcode lock). The one link is a personal vault ("save to my notes").
// This script makes existing data match that:
//
//   1. every PERSONAL vault has its linked note (locked once released);
//   2. notes that were mirrored from FAMILY vaults are removed from Notes
//      (the vault itself is untouched and still opens in Safety Net);
//   3. Safety Net cards that were posted into family chats are removed —
//      vault notices are personal, not for the whole family.
//
//   node scripts/backfillSafetyNetNotes.js          (dry run: prints counts)
//   node scripts/backfillSafetyNetNotes.js --apply  (writes)
//
// Safe to run more than once.
require("dotenv").config();
const mongoose = require("mongoose");
const SafetyNet = require("../models/kokohor/SafetyNet");
const PrivateNote = require("../models/kokohor/PrivateNotes");
const UnifiedContent = require("../models/kokohor/UnifiedContent");
const { syncCreatorNote } = require("../utils/kokohor/noteVaultSync");

(async () => {
  const apply = process.argv.includes("--apply");
  await mongoose.connect(process.env.MONGODB_URI);
  if (apply) await PrivateNote.syncIndexes().catch((e) => console.warn("index sync:", e.message));

  const nets = await SafetyNet.find({});
  const familyVaultIds = nets.filter((n) => !n.shareToMe).map((n) => n._id);

  let missingPersonalNotes = 0;
  for (const net of nets.filter((n) => n.shareToMe)) {
    const has = await PrivateNote.exists({ ownerId: net.createdBy, sourceSafetyNetId: net._id });
    if (!has) missingPersonalNotes++;
  }
  const mirroredNotes = await PrivateNote.countDocuments({
    sourceSafetyNetId: { $in: familyVaultIds },
  });
  const cardFilter = { type: "activity", "meta.sourceType": "safety_net" };
  const familyCards = await UnifiedContent.countDocuments(cardFilter);

  if (apply) {
    // Creates/updates the note for personal vaults and removes linked notes
    // for family vaults (see syncCreatorNote).
    for (const net of nets) await syncCreatorNote(null, net);
    await UnifiedContent.deleteMany(cardFilter);
  }

  console.log(
    `${apply ? "Applied" : "Dry run"}: ${nets.length} vaults; ` +
      `${missingPersonalNotes} personal vault note(s) ${apply ? "created" : "to create"}, ` +
      `${mirroredNotes} mirrored family-vault note(s) ${apply ? "removed" : "to remove"}, ` +
      `${familyCards} family-chat card(s) ${apply ? "removed" : "to remove"}.`
  );
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
