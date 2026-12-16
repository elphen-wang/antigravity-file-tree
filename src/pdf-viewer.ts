import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import * as pdfjsWorker from "pdfjs-dist/legacy/build/pdf.worker.mjs";

// Attach worker module to globalThis so pdfjs-dist runs 100% in-process without external Worker URLs (strict CSP safe)
(globalThis as unknown as { pdfjsWorker: unknown }).pdfjsWorker = pdfjsWorker;

export interface PdfRenderHandle {
  numPages: number;
  scale: number;
  renderAll: (scale: number) => Promise<void>;
  destroy: () => void;
}

export type PdfAssetFetcher = (
  kind: "cMapUrl" | "standardFontDataUrl",
  filename: string
) => Promise<Uint8Array>;

const pdfAssetCache = new Map<string, Promise<Uint8Array>>();

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export async function mountPdfViewer(
  container: HTMLElement,
  pdfBase64: string,
  initialScale = 1.15,
  fetchAsset?: PdfAssetFetcher
): Promise<PdfRenderHandle> {
  const data = base64ToUint8Array(pdfBase64);

  class FileTreeBinaryDataFactory {
    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
      if (!fetchAsset) {
        throw new Error(`No PDF asset fetcher configured for ${kind}/${filename}`);
      }
      if (kind !== "cMapUrl" && kind !== "standardFontDataUrl") {
        throw new Error(`Unsupported PDF asset kind: ${kind}`);
      }
      const cacheKey = `${kind}:${filename}`;
      let pending = pdfAssetCache.get(cacheKey);
      if (!pending) {
        pending = fetchAsset(kind, filename).catch((err) => {
          pdfAssetCache.delete(cacheKey);
          throw err;
        });
        pdfAssetCache.set(cacheKey, pending);
      }
      const bytes = await pending;
      // Return a fresh copy so PDF.js worker transfer cannot detach the cached buffer
      return bytes.slice();
    }
  }

  const loadingTask = pdfjsLib.getDocument({
    data,
    cMapUrl: fetchAsset ? "ft-cmaps/" : undefined,
    cMapPacked: true,
    standardFontDataUrl: fetchAsset ? "ft-fonts/" : undefined,
    useWorkerFetch: false,
    useWasm: false,
    useSystemFonts: true,
    disableFontFace: false,
    ...(fetchAsset ? { BinaryDataFactory: FileTreeBinaryDataFactory } : {}),
  });

  const pdfDoc = await loadingTask.promise;
  let destroyed = false;
  let currentScale = initialScale;
  const maxPages = Math.min(pdfDoc.numPages, 80);

  async function renderAll(scale: number): Promise<void> {
    if (destroyed) return;
    currentScale = Math.max(0.5, Math.min(2.5, scale));
    container.innerHTML = "";
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      if (destroyed) return;
      const page = await pdfDoc.getPage(pageNum);
      if (destroyed) return;

      const viewport = page.getViewport({ scale: currentScale });
      const pageWrap = document.createElement("div");
      pageWrap.className = "pdf-page-wrap";

      const badge = document.createElement("div");
      badge.className = "pdf-page-label";
      badge.textContent = `第 ${pageNum} / ${pdfDoc.numPages} 页`;

      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;

      pageWrap.appendChild(canvas);
      pageWrap.appendChild(badge);
      container.appendChild(pageWrap);

      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      }
    }

    if (pdfDoc.numPages > maxPages) {
      const note = document.createElement("div");
      note.className = "banner info";
      note.textContent = `文档共 ${pdfDoc.numPages} 页，当前预览前 ${maxPages} 页。`;
      container.appendChild(note);
    }
  }

  await renderAll(currentScale);

  return {
    numPages: pdfDoc.numPages,
    get scale() {
      return currentScale;
    },
    renderAll,
    destroy() {
      destroyed = true;
      void loadingTask.destroy();
    },
  };
}
