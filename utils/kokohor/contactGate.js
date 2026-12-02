/**
 * Message/call "request" gating has been removed — anyone can message or
 * call anyone directly, no approval needed first. These functions are kept
 * (rather than deleted) so every existing call site — the message socket,
 * status forwarding, the calls route — keeps working unchanged; they just
 * always report "approved" now and never touch the ContactRequest
 * collection. canonicalRoomUuid is still real and still used everywhere a
 * 1-1 room id is derived from two user ids.
 */

/** Same convention the app uses (profile.tsx / directCall.ts): sorted ids, "_"-joined. */
function canonicalRoomUuid(a, b) {
  return [String(a), String(b)].sort().join("_");
}

async function getOrCreateStatus() {
  return { status: "approved" };
}

async function gateMessage() {
  return { status: "approved", isFirstContact: false };
}

async function gateCall() {
  return { status: "approved" };
}

module.exports = {
  canonicalRoomUuid,
  getOrCreateStatus,
  gateMessage,
  gateCall,
};
