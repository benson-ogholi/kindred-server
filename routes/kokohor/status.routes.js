const express = require("express");
const router = express.Router();
const multer = require("multer");

const { protect, checkStatus } = require("../../middlewares/kokohor/authMiddleware");
const controller = require("../../controllers/kokohor/statusController");

// 50MB ceiling at the multer layer (video is the largest allowed type);
// the controller enforces the tighter per-type limit (15MB image / 50MB
// video) so the error message names the right number for what was sent.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});
const uploadMedia = (req, res, next) =>
  upload.single("media")(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ message: "File too large (50MB max)." });
    }
    return next(err);
  });

router.use(protect, checkStatus);

router.get("/", controller.list);
router.post("/", uploadMedia, controller.create);
router.post("/mute", controller.mute);
router.post("/unmute", controller.unmute);
router.post("/:id/view", controller.markViewed);
router.post("/:id/view-hidden", controller.setViewHidden);
router.get("/:id/viewers", controller.getViewers);
router.post("/:id/forward", controller.forward);
router.delete("/:id", controller.remove);

module.exports = router;
