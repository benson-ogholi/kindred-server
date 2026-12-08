const express = require("express");
const multer = require("multer");
const { protect } = require("../../middlewares/kokohor/authMiddleware");
const { uploadToBackblaze, getDirectUploadTarget } = require("../../utils/uploadToBackblaze");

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
// This route buffers the file in memory, so it keeps a ceiling (UPLOAD_MAX_MB,
// default 200). It is the fallback path: the app sends files of any size
// straight to storage through POST /uploads/direct below.
const MAX_MB = Number(process.env.UPLOAD_MAX_MB) || 200;
const MAX_BYTES = MAX_MB * 1024 * 1024;
const TOO_LARGE = `That file is larger than ${MAX_MB} MB, which is the most this upload path can take. Update the app to upload files of any size.`;

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES } });

const ALLOWED = {
  image: /^image\/(jpe?g|png|webp|heic|heif|gif)$/i,
  audio: /^audio\//i,
  video: /^video\//i,
  // Documents: anything except things a browser would execute if the public
  // link were opened (the bucket serves files with their stored type).
  document: /^(?!text\/html|application\/xhtml|image\/svg|application\/javascript|text\/javascript)[\w.+-]+\/[\w.+-]+$/i,
};
const FOLDER = {
  image: "feed/uploads/images",
  audio: "feed/uploads/audio",
  video: "feed/uploads/video",
  document: "feed/uploads/documents",
};
const KINDS = Object.keys(FOLDER);
// Where a file is filed in the bucket, by the feature it belongs to.
const SCOPES = { feed: "feed/uploads", notes: "notes", "safety-net": "safety-nets", content: "family-content" };

/**
 * POST /api/v1/uploads/direct  { fileName, mimeType, kind, scope?, size? }
 *   200 { uploadUrl, method, headers, publicUrl, maxBytes }
 *
 * No file passes through this server: the app uploads the bytes to
 * `uploadUrl` itself (streamed from disk, with progress) and then saves
 * `publicUrl` on the note / vault / post. No size cap of ours applies.
 */
const B2_SINGLE_FILE_MAX = 5 * 1000 * 1000 * 1000; // Backblaze's limit for one request
router.post("/direct", protect, async (req, res) => {
  try {
    const kind = KINDS.includes(req.body?.kind) ? req.body.kind : "document";
    const mimeType = String(req.body?.mimeType || "application/octet-stream").toLowerCase();
    if (!ALLOWED[kind].test(mimeType)) {
      return res.status(400).json({ message: `That file type (${mimeType}) isn't supported for ${kind} uploads.` });
    }
    const size = Number(req.body?.size) || 0;
    if (size > B2_SINGLE_FILE_MAX) {
      return res.status(413).json({ message: "That file is larger than 5 GB, the most our storage accepts for a single file." });
    }
    const base = SCOPES[req.body?.scope] || SCOPES.feed;
    const folder = `${base}/${kind}s/${req.user._id}`;
    const target = await getDirectUploadTarget(String(req.body?.fileName || kind), folder, mimeType);
    return res.status(200).json({ ...target, maxBytes: B2_SINGLE_FILE_MAX });
  } catch (err) {
    console.error("[uploads/direct] failed:", err.message);
    return res.status(502).json({ message: "Storage isn't reachable right now. Please try again in a moment." });
  }
});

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
        err.code === "LIMIT_FILE_SIZE" ? TOO_LARGE : `Upload failed: ${err.message}`;
      return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ message });
    });
  },
  async (req, res) => {
    try {
      const kind = KINDS.includes(req.body?.kind) ? req.body.kind : "image";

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
        return res.status(413).json({ message: TOO_LARGE });
      }

      const sniffed = sniffMime(buffer);
      if (!mimeType || mimeType === "application/octet-stream") mimeType = sniffed || mimeType;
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
