// utils/jwtUtils.js
const jwt = require("jsonwebtoken");

// Never fall back to a guessable secret in production: anyone could forge
// tokens for any account. Dev keeps a local-only fallback for convenience.
const JWT_SECRET =
  process.env.JWT_SECRET ||
  (process.env.NODE_ENV === "production"
    ? (() => {
        throw new Error("JWT_SECRET must be set in production");
      })()
    : "dev-only-insecure-secret");
if (!process.env.JWT_SECRET) {
  console.error("⚠️ [jwtUtils] JWT_SECRET is not set — using an insecure dev secret. Set it before deploying.");
}
// Up to 1 year by default so people aren't logged out of the app; override
// with JWT_EXPIRES_IN in the environment if a shorter session is wanted.
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "365d";

/**
 * Generate JWT Token
 * @param {string} userId - MongoDB _id of the user
 * @param {object} [extraClaims] - extra claims to embed, e.g.
 *        { viewOnly: true, actingParent: "<parentId>" } for a parent
 *        inspecting a child's account. These are carried IN THE TOKEN so
 *        the server can enforce them on every request — UI-only locking
 *        would be bypassable.
 * @param {string} [expiresIn] - overrides the default lifetime (view-only
 *        sessions are deliberately short-lived).
 * @returns {string} Signed JWT token
 */
const generateToken = (userId, extraClaims = {}, expiresIn = JWT_EXPIRES_IN) => {
  if (!userId) throw new Error("User ID is required to generate token");
  return jwt.sign({ id: userId, ...extraClaims }, JWT_SECRET, {
    expiresIn,
    algorithm: "HS256",
  });
};

/**
 * Verify JWT Token
 * @param {string} token
 * @returns {object} Decoded payload { id: userId }
 * @throws Error if invalid or expired
 */
const verifyToken = (token) => {
  if (!token) throw new Error("No token provided");

  try {
    // Pin the algorithm so a token can't pick a weaker/none algorithm.
    return jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
  } catch (error) {
    if (error.name === "JsonWebTokenError") throw new Error("Invalid token");
    if (error.name === "TokenExpiredError")
      throw new Error("Token has expired");
    throw new Error("Token verification failed");
  }
};

module.exports = { generateToken, verifyToken };
