const fs = require("fs");
const pdfParse = require("pdf-parse");
const { createWorker } = require("tesseract.js");

// Tesseract reads images only. PDFs use their text layer; a scanned PDF
// (no text) gets empty fields and the vendor types them in.
const OCR_MIMETYPES = ["image/jpeg", "image/png"];
const MIN_TEXT_LENGTH = 20;

async function extractViaTextLayer(filePath) {
  const buffer = fs.readFileSync(filePath);
  const { text } = await pdfParse(buffer);
  return text || "";
}

async function extractViaOCR(filePath) {
  let worker;
  try {
    // errorHandler: without it tesseract.js also throws inside its worker
    // message listener on a failed job → uncaughtException → process exit.
    // The rejected promise still reaches the catch in getDocumentText.
    worker = await createWorker("eng", undefined, { errorHandler: () => {} });
    const { data } = await worker.recognize(filePath);
    return data?.text || "";
  } finally {
    if (worker) await worker.terminate().catch(() => {}); // never leak the thread
  }
}

exports.getDocumentText = async ({ filePath, mimeType }) => {
  try {
    let rawText = "";

    if (mimeType === "application/pdf") {
      rawText = await extractViaTextLayer(filePath);
    }

    if (
      (!rawText || rawText.trim().length < MIN_TEXT_LENGTH) &&
      OCR_MIMETYPES.includes(mimeType)
    ) {
      rawText = await extractViaOCR(filePath);
    }

    return { rawText, blocks: [], provider: "local" };
  } catch (err) {
    console.error("Local document extraction failed:", err?.name || "Error");
    return { rawText: "", blocks: [], provider: "local" };
  }
};
