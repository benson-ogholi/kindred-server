/**
 * The only accounts allowed to create or manage announcements. These are the
 * same two accounts that are auto-verified at login (routes/kokohor/auth.js).
 *
 * Kept here as the single source of truth so the UI gate and the API gate can
 * never drift apart — the API check is the one that actually matters, since
 * hiding a button in the app is not access control.
 */
const AUTHORIZED_EMAILS = ["ikennaibenemee@gmail.com", "bensonogholi@gmail.com"];

const normalize = (email) => String(email || "").trim().toLowerCase();

const isAuthorizedSender = (email) => AUTHORIZED_EMAILS.includes(normalize(email));

/**
 * Express middleware — 403s anyone who isn't one of the authorized senders.
 * Must run after `protect`, which is what puts req.user on the request.
 */
const requireAuthorizedSender = (req, res, next) => {
  if (!isAuthorizedSender(req.user?.email)) {
    return res.status(403).json({
      success: false,
      message: "You're not authorized to manage announcements.",
    });
  }
  next();
};

module.exports = { AUTHORIZED_EMAILS, isAuthorizedSender, requireAuthorizedSender };
