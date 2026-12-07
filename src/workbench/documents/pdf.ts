import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export function loadPdf(data: Uint8Array) {
  return getDocument({ data, isEvalSupported: false, enableXfa: false, useSystemFonts: true });
}

export async function pageText(document: PDFDocumentProxy, page: number) {
  const content = await (await document.getPage(page)).getTextContent();
  return content.items.flatMap((item) => ("str" in item ? [item.str] : [])).join(" ");
}
