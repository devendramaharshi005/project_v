import { PDFDocument } from 'pdf-lib';

self.onmessage = async ({ data }: MessageEvent<File>) => {
  try {
    const pdf = await PDFDocument.load(await data.arrayBuffer(), { ignoreEncryption: true });
    self.postMessage(pdf.getPageCount());
  } catch {
    // Leave malformed or unsupported documents to the server's PDF parser.
    self.postMessage(null);
  }
};
