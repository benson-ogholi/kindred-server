// middleware/authMiddleware.js
const jwt = require("jsonwebtoken");
const User = require("../../models/kokohor/User");
const { verifyToken } = require("../../utils/jwtUtils");
const { blockViewOnlyWrites } = require("./viewOnly");

/**
 * Middleware to protect private routes
 * Verifies JWT token and attaches user to req
 */
const protect = async (req, res, next) => {
  let token;

  // 1. Check for Bearer token in headers
  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith("Bearer")
  ) {
    token = req.headers.authorization.split(" ")[1];

    try {
      // 2. Verify token
      const decoded = verifyToken(token);

      // 3. Find user in DB and attach to request
      // Never load secrets (password / passcode / security answer) onto req.user.
      const user = await User.findById(decoded.id).select(
        "-password -passcode -securityAnswer"
      );
      if (!user) {
        return res.status(401).json({ message: "User no longer exists" });
      }

      // 4. Suspension. Enforced here for the same reason as view-only: a
      //    separate app-level middleware would run before the user is
      //    loaded and have nothing to check. Doing it inside protect covers
      //    every protected route automatically, including ones added later.
      if (user.status === "suspended") {
        const until = user.suspension?.suspendedUntil
          ? new Date(user.suspension.suspendedUntil)
          : null;

        if (until && until.getTime() <= Date.now()) {
          // A timed suspension that has run out lifts itself rather than
          // waiting for an admin to come back and clear it.
          user.status = "active";
          user.suspension = {
            ...(user.suspension ? user.suspension.toObject?.() || user.suspension : {}),
            liftedAt: new Date(),
            liftedBy: "system:expiry",
          };
          await user.save();
        } else {
          // Logging out must stay possible, or a suspended client is stuck
          // holding a token it can never clear.
          const isLogout = req.originalUrl?.includes("/auth/logout");
          if (!isLogout) {
            return res.status(403).json({
              success: false,
              suspended: true,
              message:
                "Your account has been suspended. Please contact support if you believe this is a mistake.",
              reason: user.suspension?.reason || null,
              suspendedUntil: user.suspension?.suspendedUntil || null,
            });
          }
        }
      }

      req.user = user;
      // View-only (parent inspecting a child) travels in the token itself.
      // middlewares/kokohor/viewOnly.js turns this into a hard block on
      // every write, so a parent can look but never act as the child.
      req.viewOnly = decoded.viewOnly === true;
      req.actingParent = decoded.actingParent || null;

      // Enforced here rather than as a separate app-level middleware: a
      // global guard would run BEFORE this point and see req.viewOnly as
      // undefined. Doing it inside protect means every protected route is
      // covered automatically, including ones added later.
      return blockViewOnlyWrites(req, res, next);
    } catch (error) {
      return res.status(401).json({ message: "Not authorized, invalid or expired token" });
    }
  }

  // 4. No token provided
  if (!token) {
    return res.status(401).json({ message: "Not authorized, no token provided" });
  }
};


const checkStatus = (req, res, next) => {
  // We assume req.user is already populated by the 'protect' middleware
  if (req.user && req.user.status === 'suspended') {
    return res.status(403).json({ 
      message: "Access Denied. Your account has been suspended.",
      isSuspended: true 
    });
  }
  next();
};


module.exports = { protect ,checkStatus};