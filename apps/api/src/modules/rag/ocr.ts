import { execFile } from 'node:child_process';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { TextItem } from './parser.js';

function recognize(png: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    // Send only the rendered page, without exposing document paths or writing temp files.
    const child = execFile('tesseract', ['stdin', 'stdout', '-l', 'eng', '-c', 'tessedit_create_tsv=1'], {
      timeout: 60_000,
      killSignal: 'SIGKILL',
      maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH, OMP_THREAD_LIMIT: '1' },
    }, (error, output) => {
      if (error) reject(new Error('Tesseract could not process the page.', { cause: error }));
      else resolve(output);
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(png);
  });
}

export async function recognizePage(pdf: PDFDocumentProxy, page: PDFPageProxy): Promise<TextItem[]> {
  const { width, height } = page.getViewport({ scale: 1 });
  // Target 216 dpi, with bounded raster dimensions even for oversized paper.
  const scale = Math.min(3, Math.sqrt(8_000_000 / (width * height)), 6000 / Math.max(width, height));
  const viewport = page.getViewport({ scale });
  // PDF.js exposes the Node canvas factory as an opaque object in its types.
  type Surface = { canvas: HTMLCanvasElement & { toBuffer(format: 'image/png'): Buffer } };
  const factory = pdf.canvasFactory as {
    create(width: number, height: number): Surface;
    destroy(surface: Surface): void;
  };
  const surface = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
  try {
    await page.render({ canvas: surface.canvas, viewport }).promise;
    const tsv = await recognize(surface.canvas.toBuffer('image/png'));
    const items: TextItem[] = [];
    // TSV word boxes start at the top left. Layout expects points from the bottom left.
    for (const line of tsv.split('\n')) {
      const fields = line.split('\t');
      const text = fields[11]?.trim();
      if (fields[0] !== '5' || !text) continue;
      const left = Number(fields[6]);
      const top = Number(fields[7]);
      const w = Number(fields[8]);
      const h = Number(fields[9]);
      if (![left, top, w, h].every(Number.isFinite) || h <= 0) continue;
      items.push({ text, x: left / scale, y: (viewport.height - top - h) / scale, width: w / scale, fontSize: h / scale });
    }
    return items;
  } finally {
    factory.destroy(surface);
  }
}
