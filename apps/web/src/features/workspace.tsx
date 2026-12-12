'use client';

import type { Citation, DocumentSummary, User } from '@di/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { FileSearch, Files, LogOut, Menu, MessageSquare, Plus, Trash2, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Button, Spinner } from '@/components/ui';
import { api, ApiRequestError } from '@/lib/api';
import { ChatPanel } from './chat/chat-panel';
import { useConversations, useDeleteConversation } from './chat/hooks';
import { DocumentList } from './documents/document-list';

interface Preview {
  title: string;
  src: string;
}

export function Workspace() {
  const router = useRouter();
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ['me'], queryFn: async () => (await api<{ user: User }>('/auth/me')).user });
  const conversations = useConversations();
  const deleteConversation = useDeleteConversation();
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<Preview | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [docsDrawerOpen, setDocsDrawerOpen] = useState(false);

  const unauthenticated = me.error instanceof ApiRequestError && me.error.status === 401;
  useEffect(() => {
    if (unauthenticated) router.replace('/login');
  }, [unauthenticated, router]);

  if (me.isPending || unauthenticated) {
    return (
      <div className="flex min-h-dvh items-center justify-center text-sm text-slate-500">
        <Spinner className="mr-2" /> Loading workspace…
      </div>
    );
  }

  async function logout() {
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    qc.clear();
    router.replace('/login');
  }

  const toggleSelected = (id: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const addSelected = (id: string) =>
    setSelected((s) => {
      if (s.has(id)) return s;
      const next = new Set(s);
      next.add(id);
      return next;
    });

  const clearSelected = () => setSelected(new Set());

  const openCitation = (c: Citation) => {
    if (!c.available) return;
    setPreview({
      title: `${c.documentName} — page ${c.pageNumber}`,
      src: `/api/v1/documents/${c.documentId}/file?versionId=${c.versionId}#page=${c.pageNumber}`,
    });
  };
  const openDocument = (d: DocumentSummary) => setPreview({ title: d.name, src: `/api/v1/documents/${d.id}/file` });

  const chatsSection = (
    <section aria-labelledby="chats-heading" className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center justify-between">
        <h2 id="chats-heading" className="text-sm font-semibold text-slate-700">Recent chats</h2>
        <Button size="sm" variant="secondary" onClick={() => { setConversationId(null); setSidebarOpen(false); }}>
          <Plus className="h-4 w-4" aria-hidden /> New chat
        </Button>
      </div>
      {conversations.data?.length === 0 && <p className="text-xs text-slate-500">No conversations yet.</p>}
      <ul className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
        {conversations.data?.map((c) => (
          <li key={c.id} className="group flex items-center">
            <button
              type="button"
              onClick={() => { setConversationId(c.id); setSidebarOpen(false); }}
              aria-current={c.id === conversationId ? 'page' : undefined}
              className={clsx(
                'flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-slate-200/70',
                c.id === conversationId && 'bg-slate-200 font-medium',
              )}
            >
              <MessageSquare className="h-4 w-4 shrink-0 text-slate-500" aria-hidden />
              <span className="truncate">{c.title}</span>
            </button>
            <Button
              size="icon"
              variant="ghost"
              aria-label={`Delete chat ${c.title}`}
              onClick={() => {
                if (!confirm('Delete this conversation? This cannot be undone.')) return;
                deleteConversation.mutate(c.id);
                if (c.id === conversationId) setConversationId(null);
              }}
            >
              <Trash2 className="h-4 w-4 text-slate-500" aria-hidden />
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );

  const documentsSection = (onClose?: () => void) => (
    <DocumentList
      selected={selected}
      onToggle={toggleSelected}
      onClearSelected={clearSelected}
      onPreview={(d) => {
        openDocument(d);
        onClose?.();
      }}
    />
  );

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-3">
        <Button size="icon" variant="ghost" className="md:hidden" aria-label="Open sidebar" onClick={() => setSidebarOpen(true)}>
          <Menu className="h-5 w-5" aria-hidden />
        </Button>
        <FileSearch className="h-5 w-5 text-blue-700" aria-hidden />
        <span className="font-semibold">Document Intelligence</span>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto lg:hidden"
          aria-label="Open documents"
          onClick={() => setDocsDrawerOpen(true)}
        >
          <Files className="h-4 w-4" aria-hidden />
          <span className="hidden sm:inline">Documents</span>
        </Button>
        <span className="hidden truncate text-sm text-slate-600 sm:inline lg:ml-auto" data-testid="current-user">
          {me.data?.email}
        </span>
        <Button size="sm" variant="ghost" onClick={logout}>
          <LogOut className="h-4 w-4" aria-hidden /> Sign out
        </Button>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* Left sidebar: Recent chats */}
        <aside className="hidden w-72 shrink-0 border-r border-slate-200 bg-slate-100/60 p-3 md:flex md:flex-col" aria-label="Recent chats">
          {chatsSection}
        </aside>

        {/* Mobile left drawer: Documents + Recent chats */}
        {sidebarOpen && (
          <div className="fixed inset-0 z-30 md:hidden" role="dialog" aria-modal="true" aria-label="Sidebar">
            <div className="absolute inset-0 bg-black/30" onClick={() => setSidebarOpen(false)} />
            <aside className="absolute inset-y-0 left-0 flex w-[85%] max-w-sm flex-col gap-4 overflow-y-auto bg-slate-50 p-3 shadow-xl">
              <div className="flex justify-end">
                <Button size="icon" variant="ghost" aria-label="Close sidebar" onClick={() => setSidebarOpen(false)}>
                  <X className="h-5 w-5" aria-hidden />
                </Button>
              </div>
              {documentsSection(() => setSidebarOpen(false))}
              {chatsSection}
            </aside>
          </div>
        )}

        {/* Center: Chat panel */}
        <main className="flex min-w-0 flex-1 flex-col">
          <ChatPanel
            key={conversationId ?? 'new'}
            conversationId={conversationId}
            onConversation={setConversationId}
            selectedDocuments={[...selected]}
            onToggleDocument={toggleSelected}
            onSelectDocument={addSelected}
            onClearDocuments={clearSelected}
            onOpenCitation={openCitation}
          />
        </main>

        {/* Right sidebar: Documents (or PDF Preview when open) */}
        {preview ? (
          <aside
            className="fixed inset-0 z-40 flex flex-col bg-white lg:static lg:z-auto lg:w-[44%] lg:border-l lg:border-slate-200"
            aria-label="Source preview"
            data-testid="preview"
          >
            <div className="flex h-10 items-center gap-2 border-b border-slate-200 px-3">
              <p className="truncate text-sm font-medium">{preview.title}</p>
              <Button size="icon" variant="ghost" className="ml-auto" aria-label="Close preview" onClick={() => setPreview(null)}>
                <X className="h-4 w-4" aria-hidden />
              </Button>
            </div>
            <iframe key={preview.src} src={preview.src} title={preview.title} className="min-h-0 w-full flex-1" />
          </aside>
        ) : (
          <aside className="hidden w-80 shrink-0 border-l border-slate-200 bg-slate-100/60 p-3 lg:flex lg:flex-col" aria-label="Documents">
            {documentsSection()}
          </aside>
        )}

        {/* Tablet/mobile right drawer for Documents when < lg */}
        {docsDrawerOpen && (
          <div className="fixed inset-0 z-30 lg:hidden" role="dialog" aria-modal="true" aria-label="Documents drawer">
            <div className="absolute inset-0 bg-black/30" onClick={() => setDocsDrawerOpen(false)} />
            <aside className="absolute inset-y-0 right-0 flex w-[85%] max-w-sm flex-col overflow-y-auto bg-slate-50 p-3 shadow-xl">
              <div className="mb-2 flex justify-end">
                <Button size="icon" variant="ghost" aria-label="Close documents" onClick={() => setDocsDrawerOpen(false)}>
                  <X className="h-5 w-5" aria-hidden />
                </Button>
              </div>
              {documentsSection(() => setDocsDrawerOpen(false))}
            </aside>
          </div>
        )}
      </div>
    </div>
  );
}
