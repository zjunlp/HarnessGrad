import { useEffect, useRef, useState } from "react";
import { TextLayer, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist";
import type { EvidenceAnchor } from "./model";

function highlightText(layer: TextLayer, match: string, matchOffset?: number) {
  const pieces = layer.textContentItemsStr;
  const joined = pieces.join(" ");
  const first = matchOffset ?? joined.toLowerCase().indexOf(match.toLowerCase());
  if (first < 0) return;
  const end = first + match.length;
  let offset = 0;
  for (const [index, piece] of pieces.entries()) {
    if (offset < end && offset + piece.length > first)
      layer.textDivs[index]?.classList.add("evidence-highlight");
    offset += piece.length + 1;
  }
}

export default function PdfPage({
  document,
  pageNumber,
  zoom,
  focus,
  onQuote,
}: {
  document: PDFDocumentProxy;
  pageNumber: number;
  zoom: number;
  focus?: EvidenceAnchor;
  onQuote: (quote: EvidenceAnchor) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textLayer = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(490);
  const [status, setStatus] = useState("");
  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.max(240, Math.floor(entry.contentRect.width - 24))),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = canvas.current;
    const layer = textLayer.current;
    const host = element?.parentElement;
    if (!element || !layer || !host) return;
    let active = true;
    let painting: RenderTask | undefined;
    let text: TextLayer | undefined;
    setStatus("Rendering page…");
    void (async () => {
      const page = await document.getPage(pageNumber);
      if (!active) return;
      const scale = Math.min(3, (width / page.getViewport({ scale: 1 }).width) * zoom);
      const view = page.getViewport({ scale });
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      element.width = Math.ceil(view.width * ratio);
      element.height = Math.ceil(view.height * ratio);
      host.style.width = `${view.width}px`;
      host.style.height = `${view.height}px`;
      host.style.setProperty("--scale-factor", String(scale));
      host.style.setProperty("--total-scale-factor", String(scale));
      host.style.setProperty("--user-unit", "1");
      painting = page.render({
        canvas: element,
        viewport: view,
        transform: [ratio, 0, 0, ratio, 0, 0],
      });
      const [, content] = await Promise.all([painting.promise, page.getTextContent()]);
      if (!active) return;
      text = new TextLayer({ textContentSource: content, container: layer, viewport: view });
      await text.render();
      if (!active) return;
      if (focus?.match) highlightText(text, focus.match, focus.offset);
      setStatus(content.items.length ? "" : "This page has no selectable text.");
    })().catch((error: unknown) => {
      if (active)
        setStatus(error instanceof Error ? error.message : "Could not render the PDF page.");
    });
    return () => {
      active = false;
      painting?.cancel();
      text?.cancel();
      layer.replaceChildren();
    };
  }, [document, pageNumber, width, zoom, focus]);

  return (
    <>
      {status && (
        <p className="domain-panel-note" role="status">
          {status}
        </p>
      )}
      <div className="document-page-scroll" ref={viewport}>
        <div className="pdf-page">
          <canvas ref={canvas} aria-label={`PDF page ${pageNumber}`} />
          <div
            className="textLayer"
            ref={textLayer}
            onMouseUp={() => {
              const selection = window.getSelection();
              if (
                !selection ||
                !textLayer.current?.contains(selection.anchorNode) ||
                !textLayer.current.contains(selection.focusNode)
              )
                return;
              const quote = selection.toString().trim();
              if (quote)
                onQuote({
                  page: pageNumber,
                  quote: quote.slice(0, 1800),
                  match: quote.slice(0, 1800),
                });
            }}
          />
        </div>
      </div>
    </>
  );
}
