import { z } from 'zod';

/**
 * API contract shared by the Express API and the Next.js client.
 * Request schemas are validated on the server; response types are the
 * single source of truth for what the client renders.
 */

export const MAX_PDF_ATTACHMENTS = 5;

export const DOCUMENT_STATUSES = ['UPLOADED', 'PROCESSING', 'READY', 'FAILED', 'DELETING'] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export const VERSION_STATUSES = ['UPLOADED', 'PROCESSING', 'READY', 'FAILED', 'SUPERSEDED'] as const;
export type VersionStatus = (typeof VERSION_STATUSES)[number];

/** CURRENT: sources still active. STALE: a cited version was superseded. REMOVED: a cited document was deleted. */
export const MESSAGE_SOURCE_STATUSES = ['CURRENT', 'STALE', 'REMOVED'] as const;
export type MessageSourceStatus = (typeof MESSAGE_SOURCE_STATUSES)[number];

// ---------- Requests ----------

export const credentialsSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .pipe(z.email({ message: 'Enter a valid email address' })),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password must be at most 128 characters'),
});
export type Credentials = z.infer<typeof credentialsSchema>;

export const createConversationSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
});

export const askQuestionSchema = z.object({
  question: z.string().trim().min(1, 'Question is required').max(2000),
  /** Optional subset of owned documents to search. Omitted or empty = all ready owned documents. */
  documentIds: z.array(z.uuid()).max(50).optional(),
});
export type AskQuestionInput = z.infer<typeof askQuestionSchema>;

export const paginationSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

// ---------- Responses ----------

export interface ApiError {
  error: { code: string; message: string; details?: unknown; requestId?: string };
}

export interface User {
  id: string;
  email: string;
  createdAt: string;
}

export interface DocumentVersionSummary {
  id: string;
  versionNumber: number;
  status: VersionStatus;
  pageCount: number | null;
  fileSize: number;
  error: string | null;
  createdAt: string;
}

export interface DocumentSummary {
  id: string;
  name: string;
  status: DocumentStatus;
  /** Latest intended version (the one being processed or active). */
  currentVersion: DocumentVersionSummary | null;
  activeVersionId: string | null;
  /** True while a deletion is waiting for durable storage cleanup. */
  cleanupPending: boolean;
  createdAt: string;
  updatedAt: string;
}

export type UploadResult =
  | { filename: string; outcome: 'accepted'; document: DocumentSummary }
  | { filename: string; outcome: 'duplicate'; existingDocumentId: string; message: string }
  | { filename: string; outcome: 'rejected'; code: string; message: string };

export interface UploadResponse {
  results: UploadResult[];
}

export interface DiffLine {
  type: 'same' | 'added' | 'removed';
  text: string;
}

export interface VersionMatchCandidate {
  documentId: string;
  documentName: string;
  versionNumber: number;
  checksum: string;
  fileSize: number;
  pageCount: number | null;
  /** Content similarity ratio between 0 and 1. */
  similarity: number;
  addedLines: number;
  removedLines: number;
  unchangedLines: number;
  diffPreview: DiffLine[];
  diffTruncated: boolean;
}

export type UploadCheckResult =
  | { filename: string; checksum: string; fileSize: number; pageCount: number | null; outcome: 'new' }
  | {
      filename: string;
      checksum: string;
      fileSize: number;
      outcome: 'exact_duplicate';
      existingDocumentId: string;
      existingDocumentName: string;
      message: string;
    }
  | {
      filename: string;
      checksum: string;
      fileSize: number;
      pageCount: number | null;
      outcome: 'similar_match';
      candidates: VersionMatchCandidate[];
    }
  | { filename: string; outcome: 'rejected'; code: string; message: string };

export interface UploadCheckResponse {
  results: UploadCheckResult[];
}

export interface Citation {
  id: string;
  documentId: string;
  versionId: string;
  documentName: string;
  pageNumber: number;
  pageEnd: number;
  /** Null when the source content is no longer available (superseded or deleted). */
  excerpt: string | null;
  available: boolean;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  /** Null when the answer was removed because a source document was deleted. */
  content: string | null;
  insufficientEvidence: boolean;
  sourceStatus: MessageSourceStatus;
  citations: Citation[];
  createdAt: string;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface AskResponse {
  userMessage: Message;
  assistantMessage: Message;
}

/** Shape of the structured answer requested from the model (validated server-side). */
export const modelAnswerSchema = z.object({
  answer: z.string().max(8000),
  insufficientEvidence: z.boolean(),
  citations: z.array(z.string().max(16)).max(20),
});
export type ModelAnswer = z.infer<typeof modelAnswerSchema>;

export const CSRF_COOKIE = 'di_csrf';
export const CSRF_HEADER = 'x-csrf-token';
