import { randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import type { UploadCheckResponse, UploadResponse } from '@di/shared';
import { env } from '../../config/env.js';
import { badRequest, parseId } from '../../lib/errors.js';
import { requireAuth } from '../../middleware/auth.js';
import {
  acceptUpload,
  checkUploads,
  deleteDocument,
  getDocument,
  listDocuments,
  openCurrentFile,
  replaceDocument,
  retryDocument,
} from './service.js';
import { TMP_DIR } from './storage.js';

/** Streams uploads to private temp files with bounded size/count (never buffered in memory). */
const upload = multer({
  storage: multer.diskStorage({
    destination: TMP_DIR,
    filename: (_req, _file, cb) => cb(null, `${randomUUID()}.upload`),
  }),
  limits: {
    // Busboy signals the limit as soon as it is reached. Allow exactly the configured size.
    fileSize: Math.floor(env.MAX_UPLOAD_MB * 1024 * 1024) + 1,
    files: env.MAX_FILES_PER_UPLOAD,
    fields: 5,
    parts: env.MAX_FILES_PER_UPLOAD + 5,
  },
});

/** Removes temp files of a request that failed before the handler took ownership. */
function cleanupOnError(err: unknown, req: Request, _res: Response, next: NextFunction) {
  const files = (Array.isArray(req.files) ? req.files : req.file ? [req.file] : []) as Express.Multer.File[];
  void Promise.all(files.map((f) => import('node:fs/promises').then((fs) => fs.unlink(f.path).catch(() => undefined))));
  next(err);
}

export const documentsRouter = Router();
documentsRouter.use(requireAuth);

documentsRouter.get('/', async (req, res) => {
  res.json({ documents: await listDocuments(req.user!.id) });
});

documentsRouter.post('/check', upload.array('files'), async (req: Request, res: Response) => {
  const files = (req.files ?? []) as Express.Multer.File[];
  if (!files.length) throw badRequest('Attach at least one PDF in the "files" field');
  const results = await checkUploads(
    req.user!.id,
    files.map((f) => ({ tempPath: f.path, originalName: f.originalname })),
  );
  const body: UploadCheckResponse = { results };
  res.json(body);
}, cleanupOnError);

documentsRouter.post('/', upload.array('files'), async (req: Request, res: Response) => {
  const files = (req.files ?? []) as Express.Multer.File[];
  if (!files.length) throw badRequest('Attach at least one PDF in the "files" field');
  const results = [];
  for (const f of files) {
    results.push(await acceptUpload(req.user!.id, { tempPath: f.path, originalName: f.originalname }));
  }
  const body: UploadResponse = { results };
  res.status(results.some((r) => r.outcome === 'accepted') ? 202 : 400).json(body);
}, cleanupOnError);

documentsRouter.get('/:id', async (req, res) => {
  res.json({ document: await getDocument(req.user!.id, parseId(req.params.id, 'Document')) });
});

documentsRouter.get('/:id/file', async (req, res) => {
  const versionId = typeof req.query.versionId === 'string' ? parseId(req.query.versionId, 'Document') : undefined;
  const file = await openCurrentFile(req.user!.id, parseId(req.params.id, 'Document'), versionId);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Length', String(file.size));
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`);
  res.setHeader('Cache-Control', 'private, no-store');
  file.stream.on('error', () => res.destroy());
  file.stream.pipe(res);
});

documentsRouter.post('/:id/versions', upload.single('file'), async (req: Request, res: Response) => {
  const id = parseId(req.params.id, 'Document');
  if (!req.file) throw badRequest('Attach a PDF in the "file" field');
  const document = await replaceDocument(req.user!.id, id, { tempPath: req.file.path, originalName: req.file.originalname });
  res.status(202).json({ document });
}, cleanupOnError);

documentsRouter.post('/:id/retry', async (req, res) => {
  res.status(202).json({ document: await retryDocument(req.user!.id, parseId(req.params.id, 'Document')) });
});

documentsRouter.delete('/:id', async (req, res) => {
  res.status(202).json({ document: await deleteDocument(req.user!.id, parseId(req.params.id, 'Document')) });
});
