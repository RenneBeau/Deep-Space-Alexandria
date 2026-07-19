export type PdfOptimizationMode = "structural" | "raster";

export interface PdfOptimizationOptions {
  mode: PdfOptimizationMode;
  dpi: number;
  quality: number;
  onProgress?: (completedPages: number, totalPages: number) => void;
}

export interface PdfOptimizationResult {
  bytes: Uint8Array;
  pageCount: number;
  originalPreview: Blob;
  outputPreview: Blob;
}

const ownedBytes = (bytes: Uint8Array) => {
  const output = new Uint8Array(bytes.byteLength);
  output.set(bytes);
  return output;
};

async function loadPdf(bytes: Uint8Array) {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    "pdfjs-dist/build/pdf.worker.min.mjs",
    import.meta.url,
  ).toString();
  return pdfjs.getDocument({ data: ownedBytes(bytes) }).promise;
}

const canvasBlob = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error("Canvas encoding failed"))),
      type,
      quality,
    );
  });

async function renderPage(
  pdf: Awaited<ReturnType<typeof loadPdf>>,
  pageNumber: number,
  scale: number,
) {
  const page = await pdf.getPage(pageNumber);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Canvas rendering is unavailable");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvas, canvasContext: context, viewport }).promise;
  page.cleanup();
  return { canvas, viewport };
}

async function previewFirstPage(pdf: Awaited<ReturnType<typeof loadPdf>>) {
  const page = await pdf.getPage(1);
  const unitViewport = page.getViewport({ scale: 1 });
  page.cleanup();
  const scale = Math.min(2, 900 / Math.max(unitViewport.width, unitViewport.height));
  const { canvas } = await renderPage(pdf, 1, scale);
  return canvasBlob(canvas, "image/webp", 0.82);
}

export async function optimizePdf(
  source: Uint8Array,
  options: PdfOptimizationOptions,
): Promise<PdfOptimizationResult> {
  const originalPdf = await loadPdf(source);
  const originalPreview = await previewFirstPage(originalPdf);
  const pageCount = originalPdf.numPages;
  let output: Uint8Array;

  if (options.mode === "structural") {
    const { PDFDocument } = await import("pdf-lib");
    const document = await PDFDocument.load(ownedBytes(source));
    output = await document.save({ addDefaultPage: false, useObjectStreams: true });
    options.onProgress?.(pageCount, pageCount);
  } else {
    const { jsPDF } = await import("jspdf");
    let result: InstanceType<typeof jsPDF> | undefined;
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      const page = await originalPdf.getPage(pageNumber);
      const points = page.getViewport({ scale: 1 });
      page.cleanup();
      const rendered = await renderPage(originalPdf, pageNumber, options.dpi / 72);
      const jpeg = await canvasBlob(rendered.canvas, "image/jpeg", options.quality / 100);
      const jpegBytes = new Uint8Array(await jpeg.arrayBuffer());
      if (!result) {
        result = new jsPDF({
          compress: true,
          format: [points.width, points.height],
          orientation: points.width > points.height ? "landscape" : "portrait",
          unit: "pt",
        });
      } else {
        result.addPage(
          [points.width, points.height],
          points.width > points.height ? "landscape" : "portrait",
        );
      }
      result.addImage(jpegBytes, "JPEG", 0, 0, points.width, points.height, undefined, "FAST");
      options.onProgress?.(pageNumber, pageCount);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    if (!result) throw new Error("The PDF does not contain any pages");
    output = new Uint8Array(result.output("arraybuffer"));
  }
  await originalPdf.destroy();

  const outputPdf = await loadPdf(output);
  const outputPreview = await previewFirstPage(outputPdf);
  await outputPdf.destroy();
  return { bytes: output, pageCount, originalPreview, outputPreview };
}
