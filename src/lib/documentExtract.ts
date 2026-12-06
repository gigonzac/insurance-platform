/**
 * Extracts plain text from a policy wording document uploaded on the
 * "New product (AI agent)" screen, so it can be added to the conversation
 * sent to Claude. Supports PDF, DOCX, and plain text.
 */
import { PDFParse } from "pdf-parse";
import mammoth from "mammoth";

/** Keep the agent's prompt a sane size even if someone uploads a huge document. */
const MAX_CHARS = 20000;

export interface ExtractedDocument {
  text: string;
  truncated: boolean;
}

function clamp(text: string): ExtractedDocument {
  const trimmed = text.trim();
  if (trimmed.length > MAX_CHARS) {
    return { text: trimmed.slice(0, MAX_CHARS), truncated: true };
  }
  return { text: trimmed, truncated: false };
}

/**
 * @param buffer file contents
 * @param mimeType the browser-reported content type
 * @param fileName original file name (used to fall back on extension if the mime type is generic)
 */
export async function extractDocumentText(
  buffer: Buffer,
  mimeType: string,
  fileName: string
): Promise<ExtractedDocument> {
  const lowerName = fileName.toLowerCase();

  if (mimeType === "application/pdf" || lowerName.endsWith(".pdf")) {
    const parser = new PDFParse({ data: buffer });
    try {
      const result = await parser.getText();
      return clamp(result.text || "");
    } finally {
      await parser.destroy?.();
    }
  }

  if (
    mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    lowerName.endsWith(".docx")
  ) {
    const result = await mammoth.extractRawText({ buffer });
    return clamp(result.value || "");
  }

  if (lowerName.endsWith(".doc")) {
    throw new Error(
      "The old .doc format isn't supported -- please save the document as .docx or .pdf and upload again."
    );
  }

  // Fall back to treating it as plain text (.txt or unrecognised type).
  return clamp(buffer.toString("utf8"));
}
