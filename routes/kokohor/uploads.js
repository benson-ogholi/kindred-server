const express = require("express");
const multer = require("multer");
const { protect } = require("../../middlewares/kokohor/authMiddleware");
const { uploadToBackblaze } = require("../../utils/uploadToBackblaze");

/**
 * POST /api/v1/uploads
 *
 * Uploads ONE file to Backblaze and returns its public URL:
 *   200 { url, mimeType, size }
 *
 * The app uploads each photo / voice note here first, then creates the post
 * with plain JSON (`images: [{ url }]`). Sending files inside the post
 * request (multipart) was unreliable from the app, so posts were saved
 * without their images.
 *
 * Accepts either:
 *   - JSON  { data: "<base64 or data: URL>", mimeType, fileName, kind }
 *     (same proven path the 1-1 chat uses for photos)
 *   - multipart/form-data with a "file" field
 *
 * kind: "image" (default) | "audio" | "video" — decides the folder and the
 * allowed types.
 */
const router = express.Router();
const MAX_BYTES = 15 * 1024 * 1024;

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES } });

const ALLOWED = {
  image: /^image\/(jpe?g|png|webp|heic|heif|gif)$/i,
  audio: /^audio\//i,
  video: /^video\//i,
};
const FOLDER = { image: "feed/uploads/images", audio: "feed/uploads/audio", video: "feed/uploads/video" };

// Sniff the type from the first bytes when the client didn't say.
function sniffMime(buf) {
  if (!buf || buf.length < 12) return "";
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf.slice(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP") return "image/webp";
  if (buf.slice(0, 3).toString() === "GIF") return "image/gif";
  if (buf.slice(4, 8).toString() === "ftyp") {
    const brand = buf.slice(8, 12).toString();
    if (/hei|mif1|msf1/.test(brand)) return "image/heic";
    if (/M4A/.test(brand)) return "audio/mp4";
    return "video/mp4";
  }
  return "";
}

function decodeBase64(data) {
  const str = String(data || "");
  const match = str.match(/^data:([^;]+);base64,(.*)$/s);
  const b64 = match ? match[2] : str;
  return { buffer: Buffer.from(b64.replace(/\s/g, ""), "base64"), mimeFromUrl: match ? match[1] : "" };
}

router.post(
  "/",
  protect,
  (req, res, next) => {
    // multer only runs for multipart; JSON bodies were parsed by express.json.
    if (!req.is("multipart/form-data")) return next();
    upload.single("file")(req, res, (err) => {
      if (!err) return next();
      const message =
        err.code === "LIMIT_FILE_SIZE" ? "File is too large (max 15 MB)." : `Upload failed: ${err.message}`;
      return res.status(400).json({ message });
    });
  },
  async (req, res) => {
    try {
      const kind = ["image", "audio", "video"].includes(req.body?.kind) ? req.body.kind : "image";

      let buffer;
      let mimeType = String(req.body?.mimeType || "");
      let fileName = String(req.body?.fileName || "");

      if (req.file) {
        buffer = req.file.buffer;
        mimeType = mimeType || req.file.mimetype || "";
        fileName = fileName || req.file.originalname || "";
      } else if (req.body?.data) {
        const decoded = decodeBase64(req.body.data);
        buffer = decoded.buffer;
        mimeType = mimeType || decoded.mimeFromUrl;
      }

      if (!buffer || !buffer.length) {
        return res.status(400).json({ message: "No file received." });
      }
      if (buffer.length > MAX_BYTES) {
        return res.status(400).json({ message: "File is too large (max 15 MB)." });
      }

      const sniffed = sniffMime(buffer);
      if (!mimeType || mimeType === "application/octet-stream") mimeType = sniffed;
      if (!ALLOWED[kind].test(mimeType || "")) {
        return res.status(400).json({ message: `That file type isn't supported for ${kind} uploads.` });
      }

      const url = await uploadToBackblaze(buffer, fileName || `${kind}`, FOLDER[kind], mimeType);
      return res.status(200).json({ url, mimeType, size: buffer.length });
    } catch (err) {
      console.error("[uploads] failed:", err.message);
      return res.status(502).json({ message: "Couldn't upload the file. Please try again." });
    }
  }
);

module.exports = router;
