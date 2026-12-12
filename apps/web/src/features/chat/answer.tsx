'use client';

import type { Citation, Message } from '@di/shared';
import { clsx } from 'clsx';
import { AlertTriangle, FileText } from 'lucide-react';
import { Fragment } from 'react';

const MARKER = /\[(S\d{1,3}(?:\s*,\s*S\d{1,3})*)\]/g;

/** Renders answer text as plain text (never HTML) with evidence markers as buttons. */
function AnswerText({ text, citations, onOpen }: { text: string; citations: Citation[]; onOpen: (c: Citation) => void }) {
  const byId = new Map(citations.map((c) => [c.id, c]));
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(MARKER)) {
    parts.push(text.slice(last, m.index));
    const ids = m[1]!.split(',').map((s) => s.trim());
    parts.push(
      <span key={m.index} className="whitespace-nowrap">
        {ids.map((id) => {
          const c = byId.get(id);
          return (
            <button
              key={id}
              type="button"
              disabled={!c?.available}
              onClick={() => c && onOpen(c)}
              title={c ? `${c.documentName}, page ${c.pageNumber}` : 'Source unavailable'}
              aria-label={c ? `Source ${id}: ${c.documentName}, page ${c.pageNumber}` : `Source ${id} unavailable`}
              className="mx-0.5 rounded bg-blue-100 px-1 text-xs font-semibold text-blue-800 hover:bg-blue-200 disabled:bg-slate-100 disabled:text-slate-500"
            >
              {id}
            </button>
          );
        })}
      </span>,
    );
    last = (m.index ?? 0) + m[0].length;
  }
  parts.push(text.slice(last));
  return <p className="whitespace-pre-wrap leading-relaxed">{parts.map((p, i) => <Fragment key={i}>{p}</Fragment>)}</p>;
}

export function MessageBubble({ message, onOpen }: { message: Message; onOpen: (c: Citation) => void }) {
  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <p className="max-w-[85%] whitespace-pre-wrap rounded-lg bg-blue-700 px-3 py-2 text-sm text-white">{message.content}</p>
      </div>
    );
  }
  if (message.sourceStatus === 'REMOVED' || message.content === null) {
    return (
      <div className="rounded-lg border border-dashed border-slate-300 bg-white px-3 py-2 text-sm italic text-slate-500" data-testid="answer">
        This answer was removed because a source document was deleted.
      </div>
    );
  }
  return (
    <article
      data-testid="answer"
      className={clsx(
        'max-w-[92%] rounded-lg border bg-white px-3 py-2 text-sm',
        message.insufficientEvidence ? 'border-amber-300' : 'border-slate-200',
      )}
    >
      {message.insufficientEvidence && (
        <p className="mb-1 flex items-center gap-1 text-xs font-semibold text-amber-800">
          <AlertTriangle className="h-3.5 w-3.5" aria-hidden /> Not enough evidence in your documents
        </p>
      )}
      {message.sourceStatus === 'STALE' && (
        <p className="mb-1 flex items-center gap-1 text-xs font-semibold text-amber-800" data-testid="stale-label">
          <AlertTriangle className="h-3.5 w-3.5" aria-hidden /> Outdated: a cited document was replaced after this answer.
        </p>
      )}
      <AnswerText text={message.content} citations={message.citations} onOpen={onOpen} />
      {message.citations.length > 0 && (
        <ol className="mt-2 space-y-1 border-t border-slate-100 pt-2" aria-label="Sources">
          {message.citations.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                disabled={!c.available}
                onClick={() => onOpen(c)}
                className="w-full rounded p-1 text-left text-xs hover:bg-slate-50 disabled:cursor-not-allowed"
                data-testid="citation"
              >
                <span className="flex items-center gap-1 font-medium text-slate-700">
                  <span className="rounded bg-slate-100 px-1">{c.id}</span>
                  <FileText className="h-3.5 w-3.5" aria-hidden />
                  {c.documentName} · page {c.pageNumber}
                  {!c.available && <span className="text-amber-800">(source no longer available)</span>}
                </span>
                {c.excerpt && <span className="mt-0.5 block text-slate-600">“{c.excerpt}”</span>}
              </button>
            </li>
          ))}
        </ol>
      )}
    </article>
  );
}
