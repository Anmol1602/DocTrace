'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import Link from 'next/link';
import {
  ApiError,
  api,
  streamConversationMessage,
  type CitationItem,
  type ConversationItem,
  type ConversationScope,
  type DocumentItem,
  type MessageItem,
} from '@/lib/api';
import { SourceViewer } from './SourceViewer';

export function ChatWorkspace() {
  const [readyDocs, setReadyDocs] = useState<DocumentItem[]>([]);
  const [conversations, setConversations] = useState<ConversationItem[]>([]);
  const [activeConv, setActiveConv] = useState<ConversationItem | null>(null);
  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [scopeMode, setScopeMode] = useState<'all' | 'selected'>('all');
  const [selectedDocIds, setSelectedDocIds] = useState<number[]>([]);
  const [question, setQuestion] = useState('');
  const [progressLabel, setProgressLabel] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeCitation, setActiveCitation] = useState<CitationItem | null>(null);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const bottomRef = useRef<HTMLDivElement | null>(null);

  const loadInitial = useCallback(async () => {
    const [docsRes, convsRes] = await Promise.all([api.listDocuments(), api.listConversations()]);
    setReadyDocs(docsRes.documents.filter((d) => d.status === 'ready'));
    setConversations(convsRes.conversations);
    if (convsRes.conversations.length > 0) {
      const first = convsRes.conversations[0];
      const detail = await api.getConversation(first.id);
      setActiveConv(detail.conversation);
      setMessages(detail.messages);
    }
  }, []);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, progressLabel]);

  function currentDraftScope(): ConversationScope {
    if (scopeMode === 'all') return 'all';
    return selectedDocIds;
  }

  async function selectConversation(convId: number) {
    setError(null);
    const detail = await api.getConversation(convId);
    setActiveConv(detail.conversation);
    setMessages(detail.messages);
    setMobileSidebarOpen(false);
  }

  async function handleNewChat() {
    setError(null);
    if (scopeMode === 'selected' && selectedDocIds.length === 0) {
      setError('Select at least one document for a scoped conversation.');
      return;
    }
    const res = await api.createConversation(currentDraftScope());
    setConversations((prev) => [res.conversation, ...prev]);
    setActiveConv(res.conversation);
    setMessages([]);
    setMobileSidebarOpen(false);
  }

  async function handleDeleteConversation(convId: number) {
    await api.deleteConversation(convId);
    setConversations((prev) => prev.filter((c) => c.id !== convId));
    if (activeConv?.id === convId) {
      setActiveConv(null);
      setMessages([]);
    }
  }

  function toggleDocSelection(docId: number) {
    setSelectedDocIds((prev) =>
      prev.includes(docId) ? prev.filter((id) => id !== docId) : [...prev, docId]
    );
  }

  async function sendQuestion() {
    const trimmed = question.trim();
    if (!trimmed || sending) return;
    if (!activeConv && scopeMode === 'selected' && selectedDocIds.length === 0) {
      setError('Select at least one document or switch scope to All documents.');
      return;
    }

    setError(null);
    setSending(true);
    setProgressLabel('Starting...');
    setQuestion('');

    try {
      let targetConv = activeConv;
      if (!targetConv) {
        const created = await api.createConversation(currentDraftScope());
        targetConv = created.conversation;
        setActiveConv(targetConv);
        setConversations((prev) => [targetConv!, ...prev]);
      }

      const convId = targetConv.id;
      await streamConversationMessage(convId, trimmed, {
        onUserMessage: (msg) => {
          setMessages((prev) => [...prev, msg]);
        },
        onProgress: (_step, label) => {
          setProgressLabel(label);
        },
        onAssistantMessage: (msg) => {
          setMessages((prev) => [...prev, msg]);
        },
      });

      const refreshed = await api.listConversations();
      setConversations(refreshed.conversations);
      const updatedActive = refreshed.conversations.find((c) => c.id === convId);
      if (updatedActive) {
        setActiveConv(updatedActive);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to send question.');
    } finally {
      setSending(false);
      setProgressLabel(null);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void sendQuestion();
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendQuestion();
    }
  }

  function describeScope(scope: ConversationScope): string {
    if (scope === 'all') return 'All ready documents';
    return `${scope.length} selected document${scope.length === 1 ? '' : 's'}`;
  }

  const sidebarContent = (
    <div className="flex h-full flex-col gap-4 p-4">
      <button
        type="button"
        onClick={() => void handleNewChat()}
        className="w-full rounded-lg bg-indigo-600 px-3 py-2 text-xs font-medium text-white hover:bg-indigo-700"
      >
        + New chat
      </button>

      <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
        <p className="text-xs font-semibold text-slate-800">New chat scope</p>
        <div className="mt-2 flex flex-col gap-1.5 text-xs">
          <label className="flex cursor-pointer items-center gap-2 text-slate-700">
            <input
              type="radio"
              name="scopeMode"
              checked={scopeMode === 'all'}
              onChange={() => setScopeMode('all')}
            />
            All ready documents ({readyDocs.length})
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-slate-700">
            <input
              type="radio"
              name="scopeMode"
              checked={scopeMode === 'selected'}
              onChange={() => setScopeMode('selected')}
            />
            Selected documents
          </label>
        </div>

        {scopeMode === 'selected' && (
          <div className="mt-2 max-h-36 space-y-1 overflow-y-auto border-t border-slate-200 pt-2">
            {readyDocs.length === 0 ? (
              <p className="text-xs text-slate-500">No ready documents yet.</p>
            ) : (
              readyDocs.map((doc) => (
                <label
                  key={doc.id}
                  className="flex cursor-pointer items-center gap-2 text-xs text-slate-700"
                >
                  <input
                    type="checkbox"
                    checked={selectedDocIds.includes(doc.id)}
                    onChange={() => toggleDocSelection(doc.id)}
                  />
                  <span className="truncate">
                    {doc.name} (v{doc.version})
                  </span>
                </label>
              ))
            )}
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto">
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
          Conversations
        </p>
        {conversations.length === 0 ? (
          <p className="mt-2 text-xs text-slate-500">No conversations yet.</p>
        ) : (
          <ul className="mt-2 space-y-1">
            {conversations.map((conv) => (
              <li
                key={conv.id}
                className={`group flex items-center justify-between gap-1 rounded-lg px-2.5 py-2 text-xs ${
                  activeConv?.id === conv.id
                    ? 'bg-indigo-50 font-medium text-indigo-900'
                    : 'text-slate-700 hover:bg-slate-100'
                }`}
              >
                <button
                  type="button"
                  onClick={() => void selectConversation(conv.id)}
                  className="min-w-0 flex-1 truncate text-left"
                >
                  {conv.title}
                </button>
                <button
                  type="button"
                  aria-label={`Delete ${conv.title}`}
                  onClick={() => void handleDeleteConversation(conv.id)}
                  className="rounded px-1.5 py-0.5 text-slate-400 hover:bg-red-50 hover:text-red-700"
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );

  return (
    <div className="mx-auto flex h-[calc(100vh-57px)] max-w-6xl overflow-hidden bg-white md:border-x md:border-slate-200">
      {/* Desktop sidebar */}
      <aside className="hidden w-72 shrink-0 border-r border-slate-200 bg-white md:block">
        {sidebarContent}
      </aside>

      {/* Mobile slide-over drawer */}
      {mobileSidebarOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div className="w-72 max-w-[85vw] bg-white shadow-xl">{sidebarContent}</div>
          <button
            type="button"
            aria-label="Close sidebar"
            onClick={() => setMobileSidebarOpen(false)}
            className="flex-1 bg-slate-900/40"
          />
        </div>
      )}

      {/* Main chat pane */}
      <section className="flex min-w-0 flex-1 flex-col bg-slate-50">
        <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-white px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileSidebarOpen(true)}
              className="rounded-md border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 md:hidden"
            >
              Chats
            </button>
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-slate-900">
                {activeConv ? activeConv.title : 'New conversation'}
              </p>
              <p className="text-xs text-slate-500">
                Scope: {activeConv ? describeScope(activeConv.scope) : describeScope(currentDraftScope())}
              </p>
            </div>
          </div>
          <Link
            href="/documents"
            className="shrink-0 text-xs font-medium text-indigo-600 hover:text-indigo-500"
          >
            Manage docs ({readyDocs.length})
          </Link>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          {readyDocs.length === 0 && messages.length === 0 && (
            <div className="mx-auto max-w-lg rounded-xl border border-slate-200 bg-white p-6 text-center shadow-sm">
              <p className="text-sm font-medium text-slate-900">Upload a document to start chatting</p>
              <p className="mt-1 text-xs text-slate-600">
                Every answer is verified against retrieved passages and includes page-level citations.
              </p>
              <Link
                href="/documents"
                className="mt-4 inline-block rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-700"
              >
                Go to Documents
              </Link>
            </div>
          )}

          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
            >
              <div
                className={`max-w-2xl rounded-2xl px-4 py-3 text-sm ${
                  msg.role === 'user'
                    ? 'bg-indigo-600 text-white'
                    : msg.refused
                    ? 'border border-amber-200 bg-amber-50 text-amber-950'
                    : 'border border-slate-200 bg-white text-slate-900 shadow-sm'
                }`}
              >
                <p className="whitespace-pre-wrap break-words leading-relaxed">{msg.content}</p>

                {msg.role === 'assistant' && !msg.refused && msg.reduced_checking && (
                  <p className="mt-2 inline-block rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                    Verified with reduced checking (fallback model)
                  </p>
                )}

                {msg.role === 'assistant' && msg.citations.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-1.5 border-t border-slate-100 pt-2.5">
                    {msg.citations.map((cit, idx) => {
                      if (cit.deleted) {
                        return (
                          <span
                            key={`${msg.id}-cit-${idx}`}
                            className="inline-flex items-center rounded-md border border-slate-200 bg-slate-100 px-2 py-1 text-xs text-slate-500"
                          >
                            [{idx + 1}] Source deleted
                          </span>
                        );
                      }
                      const isPdf = cit.document_name.toLowerCase().endsWith('.pdf');
                      return (
                        <button
                          key={`${msg.id}-cit-${cit.chunk_id}-${idx}`}
                          type="button"
                          onClick={() => setActiveCitation(cit)}
                          className="inline-flex max-w-full items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-1 text-xs font-medium text-indigo-800 hover:bg-indigo-100"
                        >
                          <span>[{idx + 1}]</span>
                          <span className="truncate">{cit.document_name}</span>
                          <span className="shrink-0 text-indigo-600">
                            v{cit.version}
                            {isPdf ? ` · p.${cit.page}` : ''}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ))}

          {progressLabel && (
            <div className="flex justify-start">
              <div className="rounded-xl border border-indigo-200 bg-white px-4 py-2.5 text-xs font-medium text-indigo-700 shadow-sm">
                {progressLabel}
              </div>
            </div>
          )}

          <div ref={bottomRef} />
        </div>

        <form onSubmit={handleSubmit} className="border-t border-slate-200 bg-white p-3 sm:p-4">
          {error && (
            <div role="alert" className="mb-2 rounded-lg bg-red-50 px-3 py-1.5 text-xs text-red-700">
              {error}
            </div>
          )}
          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={sending}
              placeholder="Ask a question about your documents..."
              className="flex-1 resize-none rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 disabled:bg-slate-50"
            />
            <button
              type="submit"
              disabled={sending || question.trim().length === 0}
              className="rounded-lg bg-indigo-600 px-4 py-2.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {sending ? 'Checking...' : 'Ask'}
            </button>
          </div>
          <p className="mt-1.5 text-[11px] text-slate-500">
            Relevant document passages are sent to Google Gemini to generate and verify answers.
          </p>
        </form>
      </section>

      <SourceViewer citation={activeCitation} onClose={() => setActiveCitation(null)} />
    </div>
  );
}
