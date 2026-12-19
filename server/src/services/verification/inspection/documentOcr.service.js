// Modular OCR entrypoint delegating directly to ocrEngine.service.js without duplicating Tesseract workers.
module.exports = require('./ocrEngine.service');
