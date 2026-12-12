import type { NextFunction, Request, Response } from 'express';
import { MulterError } from 'multer';
import { ZodError } from 'zod';
import type { ApiError } from '@di/shared';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { HttpError } from '../lib/errors.js';

export function notFoundHandler(_req: Request, _res: Response, next: NextFunction): void {
  next(new HttpError(404, 'NOT_FOUND', 'Route not found'));
}

/** Converts any error into the structured ApiError body. 5xx details are never sent to clients. */
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  let httpError: HttpError;
  if (err instanceof HttpError) {
    httpError = err;
  } else if (err instanceof ZodError) {
    httpError = new HttpError(
      400,
      'VALIDATION_ERROR',
      err.issues[0]?.message ?? 'Invalid request',
      err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  } else if (err instanceof MulterError) {
    httpError =
      err.code === 'LIMIT_FILE_SIZE'
        ? new HttpError(413, 'FILE_TOO_LARGE', `File exceeds the ${env.MAX_UPLOAD_MB} MB limit`)
        : err.code === 'LIMIT_FILE_COUNT'
          ? new HttpError(413, 'TOO_MANY_FILES', `At most ${env.MAX_FILES_PER_UPLOAD} files per upload`)
          : new HttpError(400, 'INVALID_UPLOAD', 'Invalid upload request');
  } else if (isBodyParserError(err)) {
    httpError =
      err.type === 'entity.too.large'
        ? new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
        : new HttpError(400, 'INVALID_JSON', 'Malformed request body');
  } else {
    logger.error({ requestId: req.requestId, err: errorSummary(err) }, 'unhandled error');
    httpError = new HttpError(500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.');
  }
  const body: ApiError = {
    error: { code: httpError.code, message: httpError.message, details: httpError.details, requestId: req.requestId },
  };
  if (!res.headersSent) res.status(httpError.status).json(body);
}

function isBodyParserError(err: unknown): err is { type: string } {
  return typeof err === 'object' && err !== null && 'type' in err && typeof (err as { type: unknown }).type === 'string';
}

/** Name, message and stack only: never serialize arbitrary error objects (may hold content). */
export function errorSummary(err: unknown) {
  if (err instanceof Error) return { name: err.name, message: err.message, stack: err.stack };
  return { message: String(err) };
}
