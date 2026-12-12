'use client';

import type { UploadCheckResult } from '@di/shared';
import { clsx } from 'clsx';
import { AlertTriangle, FileDiff, RefreshCw, Upload, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, Spinner } from '@/components/ui';

type SimilarCheck = Extract<UploadCheckResult, { outcome: 'similar_match' }>;

export interface PendingVersionMatch {
  file: File;
  check: SimilarCheck;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function VersionMatchModal({
  match,
  position,
  total,
  busy,
  onReplace,
  onUploadNew,
  onSkip,
}: {
  match: PendingVersionMatch;
  position: number;
  total: number;
  busy: boolean;
  onReplace: (documentId: string, file: File) => void;
  onUploadNew: (file: File) => void;
  onSkip: () => void;
}) {
  const [candidateIdx, setCandidateIdx] = useState(0);

  useEffect(() => {
    setCandidateIdx(0);
  }, [match.file, match.check.checksum]);

  const candidates = match.check.candidates;
  const candidate = candidates[candidateIdx] ?? candidates[0]!;
  const similarityPct = Math.round(candidate.similarity * 100);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Possible new document version detected"
      data-testid="version-match-modal"
    >
      <div className="flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-start gap-3 border-b border-slate-200 px-5 py-4">
          <div className="mt-0.5 rounded-lg bg-amber-100 p-2 text-amber-800">
            <FileDiff className="h-5 w-5" aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-slate-900">Possible new version detected</h2>
              {total > 1 && (
                <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">
                  {position} of {total}
                </span>
              )}
              <span className="rounded bg-blue-100 px-2 py-0.5 text-xs font-semibold text-blue-800">
                {similarityPct}% similar content
              </span>
            </div>
            <p className="mt-1 text-sm text-slate-600">
              <span className="font-medium text-slate-800">{match.file.name}</span> shares similar content with{' '}
              <span className="font-medium text-slate-800">{candidate.documentName}</span> (v{candidate.versionNumber}).
              Would you like to replace the older version?
            </p>
          </div>
          <Button size="icon" variant="ghost" aria-label="Close version comparison" disabled={busy} onClick={onSkip}>
            <X className="h-4 w-4" aria-hidden />
          </Button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {candidates.length > 1 && (
            <div>
              <label htmlFor="candidate-select" className="block text-xs font-medium text-slate-600">
                Matching existing document
              </label>
              <select
                id="candidate-select"
                value={candidateIdx}
                onChange={(e) => setCandidateIdx(Number(e.target.value))}
                className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm"
              >
                {candidates.map((c, idx) => (
                  <option key={c.documentId} value={idx}>
                    {c.documentName} (v{c.versionNumber} — {Math.round(c.similarity * 100)}% similar)
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
              <p className="font-semibold text-slate-700">Existing version (v{candidate.versionNumber})</p>
              <p className="mt-1 truncate font-medium text-slate-900" title={candidate.documentName}>
                {candidate.documentName}
              </p>
              <dl className="mt-2 space-y-1 text-slate-600">
                <div className="flex justify-between gap-2">
                  <dt>SHA-256</dt>
                  <dd className="font-mono text-slate-800" title={candidate.checksum}>
                    {candidate.checksum.slice(0, 14)}…
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt>Size / Pages</dt>
                  <dd>
                    {formatBytes(candidate.fileSize)}
                    {candidate.pageCount !== null ? ` · ${candidate.pageCount}p` : ''}
                  </dd>
                </div>
              </dl>
            </div>

            <div className="rounded-lg border border-blue-200 bg-blue-50/50 p-3 text-xs">
              <p className="font-semibold text-blue-900">New upload (would become v{candidate.versionNumber + 1})</p>
              <p className="mt-1 truncate font-medium text-slate-900" title={match.file.name}>
                {match.file.name}
              </p>
              <dl className="mt-2 space-y-1 text-slate-600">
                <div className="flex justify-between gap-2">
                  <dt>SHA-256</dt>
                  <dd className="font-mono text-slate-800" title={match.check.checksum}>
                    {match.check.checksum.slice(0, 14)}…
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt>Size / Pages</dt>
                  <dd>
                    {formatBytes(match.check.fileSize)}
                    {match.check.pageCount !== null ? ` · ${match.check.pageCount}p` : ''}
                  </dd>
                </div>
              </dl>
            </div>
          </div>

          <div>
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-slate-700">Content comparison & diff</span>
              <div className="flex items-center gap-2 font-medium">
                <span className="rounded bg-green-100 px-1.5 py-0.5 text-green-800">+{candidate.addedLines} added</span>
                <span className="rounded bg-red-100 px-1.5 py-0.5 text-red-800">-{candidate.removedLines} removed</span>
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-600">{candidate.unchangedLines} unchanged</span>
              </div>
            </div>

            <div className="max-h-56 overflow-y-auto rounded-lg border border-slate-200 bg-slate-950 p-2 font-mono text-xs text-slate-100">
              {candidate.diffPreview.length === 0 ? (
                <p className="px-2 py-1 text-slate-400">
                  No line-level text differences detected (metadata or PDF formatting changed).
                </p>
              ) : (
                <ul className="space-y-0.5">
                  {candidate.diffPreview.map((line, i) => (
                    <li
                      key={i}
                      className={clsx(
                        'whitespace-pre-wrap break-words rounded px-2 py-0.5',
                        line.type === 'added' && 'bg-green-950/80 text-green-200',
                        line.type === 'removed' && 'bg-red-950/80 text-red-200',
                        line.type === 'same' && 'text-slate-400',
                      )}
                    >
                      <span className="mr-2 select-none font-bold">
                        {line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}
                      </span>
                      {line.text}
                    </li>
                  ))}
                </ul>
              )}
              {candidate.diffTruncated && (
                <p className="mt-1 border-t border-slate-800 px-2 pt-1 text-slate-400">
                  Showing first changes (diff truncated)…
                </p>
              )}
            </div>
          </div>

          <p className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            <span>
              Replacing immediately supersedes v{candidate.versionNumber} and marks prior answers citing it as stale.
            </span>
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3">
          <Button variant="ghost" size="sm" disabled={busy} onClick={onSkip}>
            Cancel
          </Button>
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => onUploadNew(match.file)}>
            <Upload className="h-4 w-4" aria-hidden /> Upload as new document
          </Button>
          <Button size="sm" disabled={busy} onClick={() => onReplace(candidate.documentId, match.file)}>
            {busy ? <Spinner /> : <RefreshCw className="h-4 w-4" aria-hidden />}
            Replace v{candidate.versionNumber}
          </Button>
        </div>
      </div>
    </div>
  );
}
