/**
 * View-only enforcement.
 *
 * When a parent inspects a child's account, the session token carries
 * `viewOnly: true` (see utils/jwtUtils.js + middlewares/kokohor/authMiddleware.js).
 * This middleware turns that claim into a hard block on anything that could
 * change state, so the parent can read the account but can never send a
 * message, post, react, edit or delete as the child — even if the client is
 * modified or the request is crafted by hand.
 *
 * Reads (GET/HEAD/OPTIONS) pass through. Everything else is refused, apart
 * from the few endpoints needed to end the session itself.
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Paths a view-only session is still allowed to POST to — ending the
 * session, and marking notifications read is deliberately NOT here (it
 * would alter the child's unread state).
 */
const ALLOWED_WRITE_PATHS = [
  "/api/v1/parental/view-only/exit",
  "/api/v1/auth/logout",
];

function isAllowedWrite(req) {
  const path = (req.originalUrl || req.url || "").split("?")[0];
  return ALLOWED_WRITE_PATHS.some((allowed) => path === allowed);
}

/**
 * App-level guard. Mount AFTER the routes that attach req.viewOnly — in
 * practice it runs per-request before the route handler because `protect`
 * populates req.viewOnly, so this is applied inside route stacks via
 * `blockViewOnlyWrites` or globally as shown in index.js.
 */
function blockViewOnlyWrites(req, res, next) {
  if (!req.viewOnly) return next();
  if (SAFE_METHODS.has(req.method)) return next();
  if (isAllowedWrite(req)) return next();

  return res.status(403).json({
    success: false,
    viewOnly: true,
    message:
      "You're viewing this account in view-only mode. Exit view-only mode to make changes.",
  });
}

module.exports = { blockViewOnlyWrites, SAFE_METHODS, ALLOWED_WRITE_PATHS };
