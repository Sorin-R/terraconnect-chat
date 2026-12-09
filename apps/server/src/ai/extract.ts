import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
export const ACCEPTED = [".pdf", ".docx", ".txt", ".md", ".csv"];

/** Plain text from an uploaded file. Throws a readable error for unsupported or empty files. */
export async function extractFileText(fileName: string, data: Buffer): Promise<string> {
  const ext = fileName.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
  let text: string;
  if (ext === ".pdf") {
    const pdf = await getDocumentProxy(new Uint8Array(data));
    const { text: pages } = await extractText(pdf, { mergePages: false });
    text = (pages as string[]).map((p) => p.trim()).join("\n\n");
  } else if (ext === ".docx") {
    text = (await mammoth.extractRawText({ buffer: data })).value;
  } else if (ext === ".txt" || ext === ".md" || ext === ".csv") {
    text = data.toString("utf8");
  } else if (ext === ".doc") {
    throw new Error("Old .doc files are not supported. Save it as .docx or PDF and upload again.");
  } else {
    throw new Error(`Unsupported file type. Upload ${ACCEPTED.join(", ")}.`);
  }
  text = text.replace(/\u0000/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (text.length < 20) throw new Error("No readable text found in this file. If it is a scanned PDF, it needs text recognition first.");
  return text.slice(0, 500_000);
}
