const B2 = require("backblaze-b2");
const crypto = require("crypto");
const path = require("path");

/**
 * Uploads a file to Backblaze B2 and returns its public URL.
 *
 * Config comes from env only (.env locally, Render's Environment tab in
 * production):
 *   B2_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET_ID, B2_BUCKET_NAME
 * The bucket must be PUBLIC ("allPublic") for the returned URL to load in
 * the app; a private bucket returns 401 for every image.
 *
 * Fixes for images that were saved but never showed:
 *  - The download host is taken from B2's authorize response
 *    (e.g. https://f005.backblazeb2.com) instead of being hard-coded.
 *  - Every file gets a unique name. The app sends several photos called
 *    "image.jpg" in the same millisecond; the old `${Date.now()}_image.jpg`
 *    name collided, so all of a post's images pointed at the same file.
 *  - The real content type is stored, so images aren't served as
 *    application/octet-stream.
 *  - Authorization is cached (it was redone for every single file, which is
 *    slow — a post with a few photos could exceed the app's request timeout).
 */
const cfg = {
  keyId: process.env.B2_KEY_ID,
  key: process.env.B2_APPLICATION_KEY,
  bucketId: process.env.B2_BUCKET_ID,
  bucketName: process.env.B2_BUCKET_NAME,
};
const MISSING_B2 = Object.entries({
  B2_KEY_ID: cfg.keyId,
  B2_APPLICATION_KEY: cfg.key,
  B2_BUCKET_ID: cfg.bucketId,
  B2_BUCKET_NAME: cfg.bucketName,
})
  .filter(([, v]) => !v)
  .map(([k]) => k);
if (MISSING_B2.length) {
  console.error(`[B2] Missing env: ${MISSING_B2.join(", ")} — uploads will fail until they are set.`);
}

const AUTH_TTL_MS = 20 * 60 * 60 * 1000; // B2 tokens last 24h
let auth = null; // { b2, downloadUrl, at }
let authPromise = null;

async function getAuth(force = false) {
  if (!force && auth && Date.now() - auth.at < AUTH_TTL_MS) return auth;
  if (!force && authPromise) return authPromise;
  if (MISSING_B2.length) {
    throw new Error(`Backblaze B2 is not configured (missing ${MISSING_B2.join(", ")})`);
  }
  authPromise = (async () => {
    const b2 = new B2({ applicationKeyId: cfg.keyId, applicationKey: cfg.key });
    const res = await b2.authorize();
    auth = { b2, downloadUrl: res.data.downloadUrl, at: Date.now() };
    return auth;
  })().finally(() => {
    authPromise = null;
  });
  return authPromise;
}

const EXT_BY_TYPE = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/heic": ".heic",
  "image/heif": ".heif",
  "image/gif": ".gif",
  "audio/m4a": ".m4a",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/aac": ".aac",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "text/plain": ".txt",
};

function uniqueFileName(folder, originalName, contentType) {
  const base = path.basename(String(originalName || "file")).replace(/[^\w.\-]+/g, "_");
  let ext = path.extname(base).toLowerCase();
  if (!ext && contentType && EXT_BY_TYPE[contentType]) ext = EXT_BY_TYPE[contentType];
  const stem = (path.basename(base, path.extname(base)) || "file").slice(0, 40);
  const id = crypto.randomBytes(6).toString("hex");
  return `${folder}/${Date.now()}_${id}_${stem}${ext}`;
}

async function uploadOnce(fileBuffer, fileName, contentType, forceAuth) {
  const { b2, downloadUrl } = await getAuth(forceAuth);
  const { data: uploadData } = await b2.getUploadUrl({ bucketId: cfg.bucketId });
  const { data: uploaded } = await b2.uploadFile({
    uploadUrl: uploadData.uploadUrl,
    uploadAuthToken: uploadData.authorizationToken,
    fileName,
    data: fileBuffer,
    mime: contentType || "b2/x-auto",
  });
  return `${downloadUrl}/file/${cfg.bucketName}/${uploaded.fileName}`;
}

async function uploadToBackblaze(fileBuffer, originalName, folder = "uploads", contentType) {
  if (!fileBuffer || !fileBuffer.length) throw new Error("Backblaze Upload failed: empty file");
  const fileName = uniqueFileName(folder, originalName, contentType);
  try {
    return await uploadOnce(fileBuffer, fileName, contentType, false);
  } catch (error) {
    // Expired token / busy upload pod: B2 says re-authorize and retry once.
    const status = error?.response?.status;
    if (status === 401 || status === 503 || status === 408 || !status) {
      try {
        return await uploadOnce(fileBuffer, fileName, contentType, true);
      } catch (retryErr) {
        error = retryErr;
      }
    }
    console.error(
      "❌ [B2] upload failed:",
      error?.response?.status || "",
      error?.response?.data?.code || "",
      error?.response?.data?.message || error.message
    );
    throw new Error(`Backblaze Upload failed: ${error?.response?.data?.message || error.message}`);
  }
}

/**
 * Direct upload: hands the app a one-file upload slot so it can send the
 * bytes straight to Backblaze instead of through this server.
 *
 * Why: everything used to be buffered in this process (multer memory
 * storage, or base64 inside a JSON body), which is what forced the 15 MB /
 * 50 MB caps — a single large video would exhaust the dyno's memory. Going
 * direct, the only ceiling is Backblaze's own 5 GB per single-request file.
 *
 * The app POSTs the raw file to `uploadUrl` with exactly `headers`; the file
 * is then public at `publicUrl`. The token only allows uploading into this
 * bucket and expires within 24 hours.
 */
async function getDirectUploadTarget(originalName, folder = "uploads", contentType) {
  const fileName = uniqueFileName(folder, originalName, contentType);
  const request = async (force) => {
    const { b2, downloadUrl } = await getAuth(force);
    const { data } = await b2.getUploadUrl({ bucketId: cfg.bucketId });
    return { data, downloadUrl };
  };
  let res;
  try {
    res = await request(false);
  } catch (error) {
    res = await request(true); // expired auth token: re-authorize once
  }
  // B2 wants the name percent-encoded, with "/" left as the folder separator.
  const encodedName = fileName.split("/").map(encodeURIComponent).join("/");
  return {
    uploadUrl: res.data.uploadUrl,
    method: "POST",
    headers: {
      Authorization: res.data.authorizationToken,
      "X-Bz-File-Name": encodedName,
      "Content-Type": contentType || "b2/x-auto",
      "X-Bz-Content-Sha1": "do_not_verify",
    },
    fileName,
    publicUrl: `${res.downloadUrl}/file/${cfg.bucketName}/${encodedName}`,
  };
}

module.exports = {
  uploadToBackblaze,
  getDirectUploadTarget,
};
