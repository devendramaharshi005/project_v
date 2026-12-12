'use client';

import { MAX_PDF_ATTACHMENTS, type Citation, type DocumentSummary, type UploadResult } from '@di/shared';
import { clsx } from 'clsx';
import { AtSign, Check, FileText, Paperclip, Send, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent, type KeyboardEvent } from 'react';
import { Alert, Button, Spinner } from '@/components/ui';
import { useCheckUpload, useDocuments, useReplace, useUpload } from '../documents/hooks';
import { VersionMatchModal, type PendingVersionMatch } from '../documents/version-match-modal';
import { usePdfLimits } from './use-pdf-limits';
import { MessageBubble } from './answer';
import { useAsk, useMessages } from './hooks';

function describeUpload(r: UploadResult): string | null {
  if (r.outcome === 'accepted') return null;
  return `${r.filename}: ${r.message}`;
}

interface MentionTrigger {
  start: number;
  end: number;
  query: string;
}

function detectMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const before = text.slice(0, caret);
  const match = /(?:^|\s)@([^\s]*)$/.exec(before);
  if (!match) return null;
  const full = match[0];
  const atOffset = full.indexOf('@');
  const start = before.length - full.length + atOffset;
  return { start, end: caret, query: match[1] ?? '' };
}

export function ChatPanel({
  conversationId,
  onConversation,
  selectedDocuments,
  onToggleDocument,
  onSelectDocument,
  onClearDocuments,
  onOpenCitation,
}: {
  conversationId: string | null;
  onConversation: (id: string) => void;
  selectedDocuments: string[];
  onToggleDocument: (id: string) => void;
  onSelectDocument: (id: string) => void;
  onClearDocuments: () => void;
  onOpenCitation: (c: Citation) => void;
}) {
  const docs = useDocuments();
  const messages = useMessages(conversationId);
  const ask = useAsk();
  const checkUpload = useCheckUpload();
  const upload = useUpload();
  const replace = useReplace();

  const [question, setQuestion] = useState('');
  const [pendingQuestion, setPendingQuestion] = useState<string | null>(null);
  const [uploadNotices, setUploadNotices] = useState<string[]>([]);
  const [staged, setStaged] = useState<File[]>([]);
  const limits = usePdfLimits(staged);
  const [skipped, setSkipped] = useState(0);
  const [progress, setProgress] = useState('');
  const resolveMatch = useRef<((id?: string) => void) | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      resolveMatch.current?.();
    };
  }, []);
  const [matchQueue, setMatchQueue] = useState<PendingVersionMatch[]>([]);
  const [matchTotal, setMatchTotal] = useState(0);
  const [dragging, setDragging] = useState(false);

  // @-mention popover state
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null);
  const [manualPickerOpen, setManualPickerOpen] = useState(false);
  const [activeOptionIdx, setActiveOptionIdx] = useState(0);

  const bottom = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);

  const readyDocs = useMemo(() => (docs.data ?? []).filter((d) => d.status === 'READY'), [docs.data]);
  const readyCount = readyDocs.length;
  const processing = docs.data?.some((d) => d.status === 'UPLOADED' || d.status === 'PROCESSING');

  const selectedSet = useMemo(() => new Set(selectedDocuments), [selectedDocuments]);
  const selectedDocObjects = useMemo(
    () => selectedDocuments.map((id) => readyDocs.find((d) => d.id === id)).filter((d): d is DocumentSummary => !!d),
    [selectedDocuments, readyDocs],
  );

  const pickerOpen = (mentionTrigger !== null || manualPickerOpen) && readyDocs.length > 0;
  const filteredMentionDocs = useMemo(() => {
    const q = (mentionTrigger?.query ?? '').trim().toLowerCase();
    if (!q) return readyDocs;
    return readyDocs.filter((d) => d.name.toLowerCase().includes(q));
  }, [readyDocs, mentionTrigger]);

  useEffect(() => {
    setActiveOptionIdx(0);
  }, [mentionTrigger?.query, pickerOpen]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages.data?.length, pendingQuestion]);

  const isUploading = Boolean(progress);
  const busy = isUploading || ask.isPending;
  const uploadError = [checkUpload, upload, replace].find((m) => m.error)?.error;

  function handleFiles(files: File[]) {
    if (!files.length || busy) return;
    const excess = staged.length + files.length - MAX_PDF_ATTACHMENTS;
    setStaged((prev) => [...prev, ...files].slice(0, MAX_PDF_ATTACHMENTS));
    setSkipped(Math.max(0, excess));
    setUploadNotices([]);
    checkUpload.reset();
    upload.reset();
    replace.reset();
  }

  function finishMatch(id?: string) {
    resolveMatch.current?.(id);
    resolveMatch.current = null;
    setMatchQueue((queue) => queue.slice(1));
  }

  async function handleConfirmReplace(documentId: string, file: File) {
    try {
      await replace.mutateAsync({ id: documentId, file });
      finishMatch(documentId);
    } catch {
      // Keep the dialog open for retry. The mutation supplies the error.
    }
  }

  async function uploadNew(files: File[]) {
    const { results } = await upload.mutateAsync(files);
    const notices = results.map(describeUpload).filter((m): m is string => !!m);
    setUploadNotices((prev) => [...prev, ...notices]);
    return results.flatMap((r) => r.outcome === 'accepted' ? [r.document.id]
      : r.outcome === 'duplicate' ? [r.existingDocumentId] : []);
  }

  async function handleConfirmUploadNew(file: File) {
    try {
      const ids = await uploadNew([file]);
      finishMatch(ids[0]);
    } catch {
      // Keep the dialog open for retry.
    }
  }

  async function sendAttachments() {
    const ids: string[] = [];
    setUploadNotices([]);
    setProgress('Checking PDFs…');
    const { results } = await checkUpload.mutateAsync(staged);
    if (!mounted.current) return [];
    const newFiles: File[] = [];
    const matches: PendingVersionMatch[] = [];
    results.forEach((res, idx) => {
      const file = staged[idx];
      if (!file) return;
      if (res.outcome === 'new') newFiles.push(file);
      else if (res.outcome === 'similar_match') matches.push({ file, check: res });
      else {
        if (res.outcome === 'exact_duplicate') ids.push(res.existingDocumentId);
        setUploadNotices((prev) => [...prev, `${res.filename}: ${res.message}`]);
      }
    });
    setProgress(`Uploading PDFs…`);
    if (newFiles.length) ids.push(...await uploadNew(newFiles));
    if (!mounted.current) return [];
    setMatchQueue(matches);
    setMatchTotal(matches.length);
    for (const match of matches) {
      const id = await new Promise<string | undefined>((resolve) => { resolveMatch.current = resolve; });
      if (!mounted.current) return [];
      if (id) ids.push(id);
      else setUploadNotices((prev) => [...prev, `Skipped ${match.file.name}`]);
    }
    setStaged([]);
    return [...new Set(ids)];
  }

  async function waitForIndexing(ids: string[]) {
    while (mounted.current) {
      const { data, isError } = await docs.refetch({ cancelRefetch: false });
      const attached = ids.map((id) => data?.find((doc) => doc.id === id));
      if (isError || attached.some((d) => !d || !['UPLOADED', 'PROCESSING', 'READY'].includes(d.status))) {
        setUploadNotices((prev) => [...prev, 'Question held. Check the attached documents and retry.']);
        return false;
      }
      const ready = attached.filter((d) => d?.status === 'READY').length;
      if (ready === ids.length) return mounted.current;
      setProgress(`Indexing PDFs… ${ready} of ${ids.length} ready`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return false;
  }

  function pickDocument(doc: DocumentSummary) {
    if (mentionTrigger) {
      onSelectDocument(doc.id);
      const next = question.slice(0, mentionTrigger.start) + question.slice(mentionTrigger.end);
      setQuestion(next.replace(/^\s+/, ''));
      setMentionTrigger(null);
      setManualPickerOpen(false);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        const pos = Math.min(mentionTrigger.start, el.value.length);
        el.setSelectionRange(pos, pos);
      });
    } else {
      onToggleDocument(doc.id);
      setManualPickerOpen(false);
      textareaRef.current?.focus();
    }
  }

  function handleQuestionChange(e: ChangeEvent<HTMLTextAreaElement>) {
    const val = e.target.value;
    setQuestion(val);
    const caret = e.target.selectionStart ?? val.length;
    const trigger = detectMentionTrigger(val, caret);
    setMentionTrigger(trigger);
    if (trigger) setManualPickerOpen(false);
  }

  function handleQuestionKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (pickerOpen && filteredMentionDocs.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveOptionIdx((i) => (i + 1) % filteredMentionDocs.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveOptionIdx((i) => (i - 1 + filteredMentionDocs.length) % filteredMentionDocs.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const chosen = filteredMentionDocs[activeOptionIdx];
        if (chosen) pickDocument(chosen);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionTrigger(null);
        setManualPickerOpen(false);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.currentTarget.form?.requestSubmit();
    }
  }

  function handleDrop(e: DragEvent<HTMLFormElement>) {
    e.preventDefault();
    setDragging(false);
    const files = [...e.dataTransfer.files];
    if (files.length) void handleFiles(files);
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const q = question.trim();
    if (busy || limits.blocked || (!staged.length && (!q || !readyCount))) return;
    let documentIds = selectedDocuments;
    if (staged.length) {
      try {
        const ids = await sendAttachments();
        if (!q || !ids.length || !mounted.current) return;
        documentIds = [...new Set([...selectedDocuments, ...ids])];
        if (documentIds.length > 50) {
          setUploadNotices((prev) => [...prev, 'Select up to 50 documents to ask this question.']);
          return;
        }
        if (!(await waitForIndexing(ids))) return;
      } catch {
        // Failed attachments remain in the composer for retry.
        return;
      } finally {
        setProgress('');
      }
    }
    setMentionTrigger(null);
    setManualPickerOpen(false);
    setPendingQuestion(q);
    setQuestion('');
    try {
      const { conversationId: id } = await ask.mutateAsync({ conversationId, question: q, documentIds });
      if (id !== conversationId) onConversation(id);
    } catch {
      setQuestion(q); // keep the question so the user can retry
    } finally {
      setPendingQuestion(null);
    }
  }

  const empty = !messages.data?.length && !pendingQuestion;
  const currentMatch = matchQueue[0];

  return (
    <section className="flex min-h-0 flex-1 flex-col" aria-label="Chat">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4" aria-live="polite">
        {messages.isPending && conversationId && (
          <p className="flex items-center gap-2 text-sm text-slate-500">
            <Spinner /> Loading conversation…
          </p>
        )}
        {messages.isError && <Alert>Could not load this conversation. {messages.error.message}</Alert>}
        {empty && (
          <div className="mx-auto mt-10 max-w-md text-center text-sm text-slate-600">
            <h2 className="mb-2 text-lg font-semibold text-slate-800">Ask your documents</h2>
            {docs.data?.length === 0 && <p>Attach PDFs and press Send from the chat box below to get started.</p>}
            {!!docs.data?.length && readyCount === 0 && (
              <p>{processing ? 'Your documents are still being processed. You can ask once one is ready.' : 'No document is ready to search. Retry or upload a PDF.'}</p>
            )}
            {readyCount > 0 && (
              <p>
                Answers cite the exact document and page they come from. Type <kbd className="rounded border border-slate-300 bg-slate-100 px-1 font-mono text-xs">@</kbd> to
                target specific documents, or ask across all ready documents.
              </p>
            )}
          </div>
        )}
        {messages.data?.map((m) => <MessageBubble key={m.id} message={m} onOpen={onOpenCitation} />)}
        {pendingQuestion && (
          <>
            <div className="flex justify-end">
              <p className="max-w-[85%] whitespace-pre-wrap rounded-lg bg-blue-700/80 px-3 py-2 text-sm text-white">{pendingQuestion}</p>
            </div>
            <p className="flex items-center gap-2 text-sm text-slate-500" role="status">
              <Spinner /> Searching your documents…
            </p>
          </>
        )}
        {ask.isError && <Alert>{ask.error.message}</Alert>}
        <div ref={bottom} />
      </div>

      <form
        onSubmit={onSubmit}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className="border-t border-slate-200 bg-white p-3"
      >
        <div className="mx-auto max-w-4xl space-y-2">
          {staged.length === MAX_PDF_ATTACHMENTS && (
            <Alert tone="warning">
              You can’t attach more than {MAX_PDF_ATTACHMENTS} PDFs per message. Remove a file to add another.
              {skipped > 0 && <span> Skipped {skipped} extra file{skipped === 1 ? '' : 's'}.</span>}
            </Alert>
          )}
          {limits.errors.some(Boolean) && (
            <Alert>
              <p className="font-medium">Remove the highlighted PDFs to send your message.</p>
              <ul className="max-h-28 list-disc overflow-auto pl-5">
                {limits.errors.map((error, i) => error && (
                  <li key={i} className="break-words">{staged[i]?.name} — {error}</li>
                ))}
              </ul>
            </Alert>
          )}
          {uploadNotices.map((n, index) => (
            <Alert key={index} tone="warning">
              <div className="flex items-start justify-between gap-2">
                <span>{n}</span>
                <button
                  type="button"
                  aria-label="Dismiss notice"
                  onClick={() => setUploadNotices((prev) => prev.filter((x) => x !== n))}
                  className="text-amber-800 hover:text-amber-950"
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              </div>
            </Alert>
          ))}
          {uploadError && <Alert>{uploadError.message}</Alert>}

          <div className="relative">
            {pickerOpen && (
              <div
                role="listbox"
                aria-label="Select documents to search"
                data-testid="at-doc-picker"
                className="absolute bottom-full left-0 z-20 mb-2 max-h-56 w-full max-w-md overflow-y-auto rounded-lg border border-slate-200 bg-white p-1.5 shadow-lg"
              >
                <div className="flex items-center justify-between px-2 py-1 text-xs font-medium text-slate-500">
                  <span>Scope question to document(s)</span>
                  <button
                    type="button"
                    onClick={() => {
                      setMentionTrigger(null);
                      setManualPickerOpen(false);
                    }}
                    className="text-slate-400 hover:text-slate-600"
                    aria-label="Close document picker"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden />
                  </button>
                </div>
                {filteredMentionDocs.length === 0 ? (
                  <p className="px-2 py-2 text-xs text-slate-500">No ready documents match “{mentionTrigger?.query}”.</p>
                ) : (
                  filteredMentionDocs.map((doc, idx) => {
                    const isPicked = selectedSet.has(doc.id);
                    const isActive = idx === activeOptionIdx;
                    return (
                      <button
                        key={doc.id}
                        type="button"
                        role="option"
                        aria-selected={isPicked}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          pickDocument(doc);
                        }}
                        className={clsx(
                          'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm',
                          isActive ? 'bg-blue-50 text-blue-900' : 'text-slate-700 hover:bg-slate-100',
                        )}
                      >
                        <FileText className="h-4 w-4 shrink-0 text-slate-500" aria-hidden />
                        <span className="min-w-0 flex-1 truncate">{doc.name}</span>
                        {doc.currentVersion && (
                          <span className="text-xs text-slate-400">v{doc.currentVersion.versionNumber}</span>
                        )}
                        {isPicked && <Check className="h-4 w-4 shrink-0 text-blue-700" aria-hidden />}
                      </button>
                    );
                  })
                )}
              </div>
            )}

            <div
              className={clsx(
                'rounded-xl border bg-white transition-shadow focus-within:border-blue-600 focus-within:ring-2 focus-within:ring-blue-600/20',
                dragging ? 'border-blue-600 bg-blue-50/40 ring-2 ring-blue-600/20' : 'border-slate-300',
              )}
            >
              {selectedDocObjects.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 px-3 pt-2.5 pb-1.5">
                  <span className="text-xs font-medium text-slate-500">Scoped to:</span>
                  {selectedDocObjects.map((doc) => (
                    <span
                      key={doc.id}
                      data-testid="selected-doc-chip"
                      className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-800 ring-1 ring-blue-200"
                    >
                      <span>@{doc.name}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${doc.name} from scope`}
                        onClick={() => onToggleDocument(doc.id)}
                        className="rounded-full p-0.5 text-blue-700 hover:bg-blue-100"
                      >
                        <X className="h-3 w-3" aria-hidden />
                      </button>
                    </span>
                  ))}
                  <button
                    type="button"
                    onClick={onClearDocuments}
                    className="ml-auto text-xs font-medium text-slate-500 hover:text-slate-800"
                  >
                    Clear
                  </button>
                </div>
              )}

              {staged.length > 0 && (
                <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto px-3 pt-3">
                  {staged.map((file, index) => (
                    <span key={index} data-testid="staged-pdf" className={clsx(
                      'flex max-w-full items-center gap-2 rounded-lg border px-2 py-1 text-xs',
                      limits.errors[index] ? 'border-red-300 bg-red-50 text-red-800' : 'border-slate-200 bg-slate-50',
                    )}>
                      <FileText className={clsx('h-4 w-4 shrink-0', !limits.errors[index] && 'text-blue-700')} aria-hidden />
                      <span className="truncate" title={file.name}>{file.name}</span>
                      <button type="button" disabled={busy} aria-label={`Remove attachment ${file.name}`}
                        onClick={() => setStaged((prev) => prev.filter((_, i) => i !== index))}>
                        <X className="h-4 w-4" aria-hidden />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {limits.checking && <p role="status" className="px-3 pt-2 text-xs text-slate-600">Checking PDF page counts…</p>}
              {progress && <p role="status" className="px-3 pt-2 text-xs text-blue-700">{progress}</p>}
              <label htmlFor="question" className="sr-only">
                Your question
              </label>
              <textarea
                ref={textareaRef}
                id="question"
                rows={2}
                maxLength={2000}
                value={question}
                onChange={handleQuestionChange}
                onKeyDown={handleQuestionKeyDown}
                placeholder={
                  staged.length ? 'Add an optional question, then press Send' : readyCount
                    ? 'Ask a question… (type @ to select specific docs, or drop PDFs)'
                    : 'Attach PDFs and press Send below to start asking questions'
                }
                disabled={busy || (!readyCount && !staged.length)}
                className="block w-full resize-none rounded-t-xl border-0 bg-transparent px-3.5 pt-3 pb-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none disabled:cursor-not-allowed disabled:text-slate-400"
              />

              <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pb-2.5 pt-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    ref={uploadInputRef}
                    type="file"
                    accept="application/pdf,.pdf"
                    multiple
                    hidden
                    data-testid="upload-input"
                    aria-label="Upload PDF files"
                    onChange={(e) => {
                      const files = [...(e.target.files ?? [])];
                      e.target.value = '';
                      void handleFiles(files);
                    }}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy || staged.length >= MAX_PDF_ATTACHMENTS}
                    onClick={() => uploadInputRef.current?.click()}
                    aria-label="Attach PDFs"
                    title="Attach PDF files"
                  >
                    {isUploading ? <Spinner className="h-3.5 w-3.5" /> : <Paperclip className="h-3.5 w-3.5" aria-hidden />}
                    <span>Attach PDFs</span>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={readyCount === 0}
                    onClick={() => {
                      setManualPickerOpen((open) => !open);
                      textareaRef.current?.focus();
                    }}
                    aria-label="Mention document with @"
                    title="Select documents with @"
                  >
                    <AtSign className="h-3.5 w-3.5" aria-hidden />
                    <span>Docs</span>
                  </Button>
                  <span className="hidden text-xs text-slate-500 sm:inline">
                    {selectedDocObjects.length
                      ? `Searching ${selectedDocObjects.length} selected`
                      : 'Searching all ready docs'}{' '}
                    · {staged.length}/{MAX_PDF_ATTACHMENTS} PDFs attached
                  </span>
                </div>

                <Button type="submit" size="sm" disabled={busy || limits.blocked || (!staged.length && (!question.trim() || !readyCount))} aria-label={staged.length ? 'Send attachments' : 'Send question'}>
                  {ask.isPending ? <Spinner /> : <Send className="h-4 w-4" aria-hidden />}
                </Button>
              </div>
            </div>
          </div>
        </div>
      </form>

      {currentMatch && (
        <VersionMatchModal
          match={currentMatch}
          position={matchTotal - matchQueue.length + 1}
          total={matchTotal}
          busy={upload.isPending || replace.isPending}
          onReplace={handleConfirmReplace}
          onUploadNew={handleConfirmUploadNew}
          onSkip={() => finishMatch()}
        />
      )}
    </section>
  );
}
