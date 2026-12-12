import { createRequire } from 'node:module';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { expect, it, vi } from 'vitest';
import { parsePdf } from '../../src/modules/rag/parser.js';

it('uses OCR only for the image page and preserves source page numbers', async () => {
  const source = await PDFDocument.create();
  source.addPage([480, 120]).drawText('Invoice number 48291 is approved', { size: 22, x: 20, y: 55 });
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const root = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const pdf = await getDocument({
    data: await source.save(), standardFontDataUrl: path.join(root, 'standard_fonts') + path.sep,
  }).promise;
  const page = await pdf.getPage(1);
  const viewport = page.getViewport({ scale: 3 });
  const factory = pdf.canvasFactory as { create(w: number, h: number): {
    canvas: HTMLCanvasElement & { toBuffer(type: string): Buffer };
  } };
  const { canvas } = factory.create(viewport.width, viewport.height);
  await page.render({ canvas, viewport }).promise;
  const png = canvas.toBuffer('image/png');
  await pdf.loadingTask.destroy();

  const mixed = await PDFDocument.create();
  mixed.addPage().drawText('Native text stays searchable');
  const image = await mixed.embedPng(png);
  mixed.addPage([480, 120]).drawImage(image, { width: 480, height: 120 });
  const beforeOcr = vi.fn(async () => {});
  const parsed = await parsePdf(await mixed.save(), 2, beforeOcr);
  expect(beforeOcr).toHaveBeenCalledTimes(1);
  expect(parsed.blocks).toContainEqual(expect.objectContaining({ page: 1, text: 'Native text stays searchable' }));
  expect(parsed.blocks).toContainEqual(expect.objectContaining({ page: 2, text: expect.stringContaining('48291') }));
}, 20000);
