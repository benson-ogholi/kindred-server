const multer = require("multer");

const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: {
    fileSize: (Number(process.env.UPLOAD_MAX_MB) || 200) * 1024 * 1024, // buffered in memory, see UPLOAD_MAX_MB
  },
});

module.exports = {upload};
