'use client';

import type { DocumentStatus, DocumentSummary } from '@di/shared';
import { clsx } from 'clsx';
import { Eye, FileText, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { Alert, Button, Spinner } from '@/components/ui';
import { useDelete, useDocuments, useReplace, useRetry } from './hooks';

const STATUS_STYLE: Record<DocumentStatus, string> = {
  UPLOADED: 'bg-slate-100 text-slate-700',
  PROCESSING: 'bg-blue-100 text-blue-800',
  READY: 'bg-green-100 text-green-800',
  FAILED: 'bg-red-100 text-red-800',
  DELETING: 'bg-amber-100 text-amber-900',
};

function StatusBadge({ doc }: { doc: DocumentSummary }) {
  const label = doc.status === 'DELETING' ? 'Deleting (cleanup pending)' : doc.status.charAt(0) + doc.status.slice(1).toLowerCase();
  return (
    <span className={clsx('inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium', STATUS_STYLE[doc.status])}>
      {(doc.status === 'PROCESSING' || doc.status === 'UPLOADED') && <Spinner className="h-3 w-3" label="Processing" />}
      {label}
    </span>
  );
}

export function DocumentList({
  selected,
  onToggle,
  onClearSelected,
  onPreview,
}: {
  selected: Set<string>;
  onToggle: (id: string) => void;
  onClearSelected: () => void;
  onPreview: (doc: DocumentSummary) => void;
}) {
  const docs = useDocuments();
  const replace = useReplace();
  const retry = useRetry();
  const remove = useDelete();
  const replaceInput = useRef<HTMLInputElement>(null);
  const [replaceTarget, setReplaceTarget] = useState<DocumentSummary | null>(null);

  const mutationError = [replace, retry, remove].find((m) => m.error)?.error;
  const readyCount = docs.data?.filter((d) => d.status === 'READY').length ?? 0;

  return (
    <section aria-labelledby="docs-heading" className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 id="docs-heading" className="text-sm font-semibold text-slate-700">
          Documents
          {docs.data && (
            <span className="ml-1.5 rounded bg-slate-200 px-1.5 py-0.5 text-xs font-medium text-slate-600">
              {readyCount}/{docs.data.length}
            </span>
          )}
        </h2>
        {selected.size > 0 && (
          <button
            type="button"
            onClick={onClearSelected}
            className="text-xs font-medium text-blue-700 hover:underline"
          >
            Clear scope
          </button>
        )}
        <input
          ref={replaceInput}
          type="file"
          accept="application/pdf,.pdf"
          hidden
          data-testid="replace-input"
          aria-label="Replacement PDF"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file && replaceTarget) replace.mutate({ id: replaceTarget.id, file });
            setReplaceTarget(null);
          }}
        />
      </div>

      {mutationError && <Alert>{mutationError.message}</Alert>}
      {docs.isPending && <p className="flex items-center gap-2 text-sm text-slate-500"><Spinner /> Loading documents…</p>}
      {docs.isError && <Alert>Could not load documents. {docs.error.message}</Alert>}
      {docs.data?.length === 0 && (
        <p className="rounded-md border border-dashed border-slate-300 bg-white/60 p-3 text-xs text-slate-600">
          No documents yet. Attach PDFs in chat and press Send.
        </p>
      )}
      {!!docs.data?.length && (
        <p className="text-xs text-slate-500">
          {selected.size
            ? `Searching ${selected.size} @-selected document(s)`
            : 'Searching all ready documents (type @ in chat to scope)'}
        </p>
      )}

      <ul className="min-h-0 flex-1 space-y-1.5 overflow-y-auto" aria-label="Your documents">
        {docs.data?.map((doc) => {
          const busy = doc.status === 'DELETING';
          const isSelected = selected.has(doc.id);
          return (
            <li
              key={doc.id}
              className={clsx(
                'rounded-md border bg-white p-2 transition-colors',
                isSelected ? 'border-blue-500 ring-1 ring-blue-500/20' : 'border-slate-200',
              )}
              data-testid="document-item"
            >
              <div className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={isSelected}
                  disabled={doc.status !== 'READY'}
                  onChange={() => onToggle(doc.id)}
                  aria-label={`Limit questions to ${doc.name}`}
                />
                <FileText className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium" title={doc.name}>{doc.name}</p>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                    <StatusBadge doc={doc} />
                    {doc.currentVersion && <span>v{doc.currentVersion.versionNumber}</span>}
                    <time dateTime={doc.createdAt}>{new Date(doc.createdAt).toLocaleString()}</time>
                  </div>
                  {doc.status === 'FAILED' && doc.currentVersion?.error && (
                    <p className="mt-1 text-xs text-red-700">{doc.currentVersion.error}</p>
                  )}
                </div>
              </div>
              {!busy && (
                <div className="mt-1 flex justify-end gap-0.5">
                  <Button size="icon" variant="ghost" title="Preview PDF" aria-label={`Preview ${doc.name}`} onClick={() => onPreview(doc)}>
                    <Eye className="h-4 w-4" aria-hidden />
                  </Button>
                  {doc.status === 'FAILED' && (
                    <Button size="icon" variant="ghost" title="Retry processing" aria-label={`Retry ${doc.name}`} onClick={() => retry.mutate(doc.id)}>
                      <RotateCcw className="h-4 w-4" aria-hidden />
                    </Button>
                  )}
                  <Button
                    size="icon"
                    variant="ghost"
                    title="Replace with a new version"
                    aria-label={`Replace ${doc.name}`}
                    onClick={() => {
                      if (!confirm(`Replace "${doc.name}"? The current version stops being searchable immediately and answers citing it are marked stale.`)) return;
                      setReplaceTarget(doc);
                      replaceInput.current?.click();
                    }}
                  >
                    <RefreshCw className="h-4 w-4" aria-hidden />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    title="Delete document"
                    aria-label={`Delete ${doc.name}`}
                    onClick={() => {
                      if (confirm(`Delete "${doc.name}"? Its content and every answer that cited it will be removed. This cannot be undone.`)) {
                        remove.mutate(doc.id);
                      }
                    }}
                  >
                    <Trash2 className="h-4 w-4 text-red-700" aria-hidden />
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
