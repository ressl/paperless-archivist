import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, ExternalLink, MessagesSquare, MessageSquare, Pencil, Plus, Send, Trash2, X } from 'lucide-react';
import { api, DocumentChatMessage, DocumentChatSession, DocumentChatSource } from '../api/client';
import { useI18n } from '../i18n/I18nProvider';
import { useConfirm } from '../lib/ConfirmDialog';
import { parseDocumentId } from '../lib/documentId';
import { replaceLocation, routePath } from '../lib/router';
import { useToast } from '../lib/toast';
import { Button, PageHeader, localizedErrorMessage, run } from '../lib/ui';
import { LoadingState, ErrorState } from '../lib/states';
import { useResource } from '../lib/useResource';
import { Markdown, safeHttpUrl, type DocumentUrl } from './markdown';
import { useChatDrafts } from './useChatDrafts';

const NO_SESSIONS: DocumentChatSession[] = [];
const NO_MESSAGES: DocumentChatMessage[] = [];

type PendingAnswer = {
  /** null while the session is still being created. */
  sessionId: string | null;
  question: string;
  /** Streamed answer so far (#449). */
  answer: string;
  sources: DocumentChatSource[];
};

/**
 * Document ids handed over from the Inventory ("Ask in chat", #449) via
 * `/chat?documents=1,2`. Read once on mount; the query is then removed so a
 * reload does not re-apply it.
 */
function initialDocumentIds(): string {
  if (typeof window === 'undefined') return '';
  const raw = new URLSearchParams(window.location.search).getAll('documents').join(',').trim();
  const ids = parseDocumentIds(raw);
  // Keep malformed filters visible so they cannot silently expand a scoped
  // question to the entire inventory.
  return ids ? ids.join(', ') : raw;
}

export function DocumentChat({ setError }: { setError: (error: string | null) => void }) {
  const { t, formatDateTime } = useI18n();
  const toast = useToast();
  const { confirm, dialog: confirmDialog } = useConfirm();
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  // Mirrors activeSessionId synchronously (a click updates it before React
  // commits), so sendMessage can tell whether the user switched sessions
  // while its request was in flight. (#272, #286)
  const activeSessionIdRef = useRef<string | null>(null);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const sessionsToggle = useRef<HTMLButtonElement>(null);
  const [sessionTitle, setSessionTitle] = useState(t('chat.default_session_title'));
  const drafts = useChatDrafts(activeSessionId, initialDocumentIds);
  const { question, documentIds, otherDrafts } = drafts.draft;
  const questionRef = useRef<HTMLTextAreaElement>(null);
  const scopeHintId = useId();
  const questionHintId = useId();
  const scopedIds = parseDocumentIds(documentIds);
  // Match the API's Rust chars().count(), including non-BMP characters.
  const questionLength = Array.from(question.trim()).length;
  const invalidLength = questionLength < 3 || questionLength > 4000;
  const questionId = useId();
  // "Ask in chat" starts a fresh conversation instead of continuing the
  // most recent session.
  const startFreshRef = useRef(documentIds !== '');
  const editDraft = (value: { question: string } | { documentIds: string }) => {
    // A late initial list must not move a question into an existing session.
    if (activeSessionId === null) startFreshRef.current = true;
    drafts.update(activeSessionId, value);
  };
  const [busy, setBusy] = useState(false);
  const canSend = !invalidLength && scopedIds !== false && !busy;
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  // Aborts an in-flight stream when the page unmounts; the backend still
  // stores the answer.
  const streamAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (startFreshRef.current) replaceLocation(routePath('chat'));
    return () => streamAbortRef.current?.abort();
  }, []);

  // Message state is owned by the newest request for the active session:
  // useResource aborts and ignores older requests (A -> B -> A, a late
  // post-send refresh after a switch), including their errors. (#286, #444)
  const messagesResource = useResource(
    async (signal) => (activeSessionId ? (await api.chatMessages(activeSessionId, { signal })).items : NO_MESSAGES),
    [activeSessionId]
  );
  const messages = messagesResource.data ?? NO_MESSAGES;
  // #428: optimistic user message + "thinking" indicator while the answer is
  // generated; #449: the streamed answer grows in place.
  const [pending, setPending] = useState<PendingAnswer | null>(null);
  // Auto-scroll only while the reader is at (or near) the bottom, so reading
  // older messages is not interrupted by a new answer.
  const logRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  const selectSession = (sessionId: string | null) => {
    if (activeSessionIdRef.current === sessionId) return;
    activeSessionIdRef.current = sessionId;
    // A response for the previous session landing before the switch commits
    // must not be shown.
    messagesResource.cancel();
    setActiveSessionId(sessionId);
  };

  const sessionsResource = useResource((signal) => api.chatSessions({ signal }), [], {
    onSuccess: (data) => {
      if (activeSessionIdRef.current === null && !startFreshRef.current && data.items[0]) selectSession(data.items[0].id);
    }
  });
  const sessions = sessionsResource.data?.items ?? NO_SESSIONS;
  const paperlessBase = safeHttpUrl(sessionsResource.data?.paperless_base ?? '')?.replace(/\/+$/, '') ?? null;
  const documentUrl = useCallback<DocumentUrl>(
    (id) => (paperlessBase ? `${paperlessBase}/documents/${id}/details` : null),
    [paperlessBase]
  );
  const loadSessions = sessionsResource.reload;
  const updateSessions = (update: (current: DocumentChatSession[]) => DocumentChatSession[]) =>
    sessionsResource.setData((current) => ({
      paperless_base: current?.paperless_base ?? '',
      items: update(current?.items ?? NO_SESSIONS)
    }));

  const createSession = async () => {
    const created = await api.createChatSession(sessionTitle);
    const now = new Date().toISOString();
    updateSessions((current) => [{ id: created.id, title: created.title, created_at: now, updated_at: now }, ...current]);
    if (activeSessionId === null) drafts.attachToCreated(created.id);
    if (activeSessionIdRef.current === activeSessionId) {
      startFreshRef.current = false;
      selectSession(created.id);
      setSessionsOpen(false);
    }
  };

  const renameSession = async (sessionId: string, title: string) => {
    const renamed = await api.renameChatSession(sessionId, title);
    updateSessions((current) => current.map((item) => (item.id === sessionId ? { ...item, title: renamed.title } : item)));
    setRenaming(null);
    toast.notify({ tone: 'success', message: t('chat.renamed') });
  };

  const deleteSession = async (session: DocumentChatSession) => {
    const confirmed = await confirm({
      title: t('chat.delete_confirm_title'),
      description: t('chat.delete_confirm_description', { title: session.title }),
      confirmLabel: t('chat.delete_confirm'),
      tone: 'danger'
    });
    if (!confirmed) return;
    await api.deleteChatSession(session.id);
    drafts.discard(session.id);
    const remaining = sessions.filter((item) => item.id !== session.id);
    updateSessions(() => remaining);
    if (activeSessionIdRef.current === session.id) selectSession(remaining[0]?.id ?? null);
    toast.notify({ tone: 'success', message: t('chat.deleted') });
  };

  const sendMessage = async () => {
    const trimmed = question.trim();
    const ids = scopedIds;
    if (ids === false) return;

    // Show the question immediately and follow it to the bottom (#428).
    let sessionId = activeSessionId;
    drafts.update(sessionId, { question: '' });
    stickToBottomRef.current = true;
    setPending({ sessionId: activeSessionId, question: trimmed, answer: '', sources: [] });
    const abort = new AbortController();
    streamAbortRef.current = abort;
    try {
      if (sessionId === null) {
        const created = await api.createChatSession(chatTitleFromQuestion(trimmed));
        sessionId = created.id;
        drafts.attachToCreated(sessionId);
        startFreshRef.current = false;
        setPending((current) => (current ? { ...current, sessionId } : current));
        if (activeSessionIdRef.current === null) selectSession(sessionId);
        await loadSessions();
      }

      // #449: stream the answer; the provider is only ever called by the API.
      const result = await api.streamChatMessage(
        sessionId,
        { question: trimmed, document_ids: ids, max_sources: 6 },
        {
          onSources: (sources) => setPending((current) => (current ? { ...current, sources } : current)),
          onDelta: (text) => setPending((current) => (current ? { ...current, answer: current.answer + text } : current))
        },
        { signal: abort.signal }
      );
      // The final event acknowledges a committed exchange. Keep that answer
      // even if the follow-up history request fails. Retrying history must
      // never send a second question to the provider.
      if (activeSessionIdRef.current === sessionId) {
        const common = { session_id: sessionId, created_at: new Date().toISOString() };
        const exchange: DocumentChatMessage[] = [
          { ...common, id: result.user_message_id, role: 'user', content: trimmed, sources: [] },
          { ...common, id: result.assistant_message_id, role: 'assistant', content: result.answer, sources: result.sources }
        ];
        messagesResource.setData((current = []) => [
          ...current,
          ...exchange.filter((item) => !current.some(({ id }) => id === item.id))
        ]);
        setPending(null);
        await Promise.all([loadSessions(), messagesResource.reload()]);
      } else {
        await loadSessions();
      }
    } catch (err) {
      if (abort.signal.aborted) return;
      drafts.restore(sessionId, { question, documentIds });
      throw err;
    } finally {
      if (streamAbortRef.current === abort) streamAbortRef.current = null;
      setPending(null);
    }
  };

  const showPending = pending !== null && pending.sessionId === activeSessionId;
  const streaming = showPending && pending !== null && pending.answer !== '';

  const onLogScroll = () => {
    const log = logRef.current;
    if (!log) return;
    stickToBottomRef.current = log.scrollHeight - log.scrollTop - log.clientHeight < 48;
  };

  // Keep the newest message in view when the reader is following along.
  useLayoutEffect(() => {
    const log = logRef.current;
    if (!log || !stickToBottomRef.current) return;
    log.scrollTop = log.scrollHeight;
  }, [messages, showPending, pending?.answer, activeSessionId, otherDrafts]);

  // A session switch starts at the latest message again.
  useEffect(() => {
    stickToBottomRef.current = true;
  }, [activeSessionId]);

  const topic = sessions.find((session) => session.id === activeSessionId)?.title || t('chat.new_chat');

  return (
    <section className="page chat-page">
      <PageHeader title={t('chat.title')}>
        <button
          ref={sessionsToggle}
          className="chat-sessions-toggle"
          aria-controls="chat-sessions"
          aria-expanded={sessionsOpen}
          onClick={() => setSessionsOpen((open) => !open)}
        >
          <MessagesSquare size={16} /> {t('chat.sessions_label')}
        </button>
      </PageHeader>
      <div className="chat-layout">
        <aside
          id="chat-sessions"
          className="chat-sessions card"
          data-open={sessionsOpen}
          aria-label={t('chat.sessions_label')}
          onKeyDown={(event) => {
            if (sessionsOpen && !renaming && event.key === 'Escape') {
              setSessionsOpen(false);
              sessionsToggle.current?.focus();
            }
          }}
        >
          <h3>{t('chat.sessions_label')}</h3>
          <form
            className="chat-session-form"
            onSubmit={(event) => {
              event.preventDefault();
              void run(setBusy, setError, createSession, t);
            }}
          >
            <input value={sessionTitle} onChange={(event) => setSessionTitle(event.target.value)} aria-label={t('chat.new_chat')} />
            <Button variant="secondary" icon={<Plus size={18} />} title={t('chat.new_chat')} aria-label={t('chat.new_chat')} disabled={busy} />
          </form>
          <ul className="chat-session-list">
            {drafts.showUnassigned && (
              <li>
                <button
                  type="button"
                  className="chat-session-select"
                  onClick={() => {
                    startFreshRef.current = true;
                    selectSession(null);
                    setSessionsOpen(false);
                  }}
                >
                  <span>{t('chat.new_chat')}</span>
                  <small className="chat-draft">{t('status.draft')}</small>
                </button>
              </li>
            )}
            {sessions.map((session) =>
              renaming?.id === session.id ? (
                <li key={session.id}>
                  <form
                    className="chat-session-rename"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void run(setBusy, setError, () => renameSession(session.id, renaming.title), t);
                    }}
                  >
                    <input
                      value={renaming.title}
                      autoFocus
                      maxLength={200}
                      aria-label={t('chat.rename_label')}
                      onChange={(event) => setRenaming({ id: session.id, title: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') setRenaming(null);
                      }}
                    />
                    <button type="submit" className="ghost-button" title={t('chat.rename_save')} aria-label={t('chat.rename_save')} disabled={busy || !renaming.title.trim()}>
                      <Check size={16} aria-hidden="true" />
                    </button>
                    <button type="button" className="ghost-button" title={t('generic.cancel')} aria-label={t('generic.cancel')} onClick={() => setRenaming(null)}>
                      <X size={16} aria-hidden="true" />
                    </button>
                  </form>
                </li>
              ) : (
                <li key={session.id} className={session.id === activeSessionId ? 'active' : ''}>
                  <button
                    type="button"
                    className="chat-session-select"
                    title={session.title}
                    aria-current={session.id === activeSessionId ? 'true' : undefined}
                    onClick={() => {
                      startFreshRef.current = false;
                      selectSession(session.id);
                      setSessionsOpen(false);
                    }}
                  >
                    <span>{session.title}</span>
                    {drafts.hasQuestion(session.id)
                      ? <small className="chat-draft">{t('status.draft')}</small>
                      : <small>{formatDateTime(session.updated_at)}</small>}
                  </button>
                  <span className="chat-session-actions">
                    <button
                      type="button"
                      className="ghost-button"
                      title={t('chat.rename')}
                      aria-label={t('chat.rename_session', { title: session.title })}
                      onClick={() => setRenaming({ id: session.id, title: session.title })}
                    >
                      <Pencil size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="ghost-button"
                      title={t('chat.delete_confirm')}
                      aria-label={t('chat.delete_session', { title: session.title })}
                      disabled={busy}
                      onClick={() => void run(setBusy, setError, () => deleteSession(session), t)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </span>
                </li>
              )
            )}
          </ul>
        </aside>
        <div className="chat-panel card">
          <h3 className="chat-topic">
            <MessageSquare size={17} aria-hidden="true" />
            <span>{topic}</span>
          </h3>
          {/* #428: transcript is a polite live log, so new answers (and the
              thinking indicator) are announced without stealing focus.
              #449: aria-busy while an answer streams, so it is announced
              once complete instead of token by token. */}
          <div
            className="chat-messages"
            ref={logRef}
            role="log"
            tabIndex={0}
            aria-live="polite"
            aria-relevant="additions"
            aria-busy={streaming || undefined}
            aria-label={t('chat.transcript')}
            onScroll={onLogScroll}
          >
            {sessionsResource.error != null && (
              <ErrorState compact title={localizedErrorMessage(sessionsResource.error, t)} onRetry={() => void loadSessions()} />
            )}
            {messagesResource.error != null && (
              <ErrorState compact title={localizedErrorMessage(messagesResource.error, t)} onRetry={() => void messagesResource.reload()} />
            )}
            {messages.length === 0 && !otherDrafts.length && !showPending && !messagesResource.error && !sessionsResource.error && (
              messagesResource.loading || sessionsResource.loading ? (
                <LoadingState compact label={t('generic.loading')} />
              ) : (
                <div className="empty-state"><MessagesSquare size={32} aria-hidden="true" />{t('chat.no_messages')}</div>
              )
            )}
            <ChatHistory messages={messages} documentUrl={documentUrl} />
            {otherDrafts.map((draft, index) => (
              <article key={index} className="chat-message user chat-unsent">
                <header>
                  <strong>{t('status.draft')}</strong>
                  {draft.documentIds && <span>{t('chat.document_ids_label')} · {draft.documentIds}</span>}
                </header>
                <p className="chat-question">{draft.question}</p>
                <footer>
                  <button type="button" onClick={() => {
                    drafts.resolveDraft(index, 'use');
                    questionRef.current?.focus();
                  }}>{t('chat.use_draft')}</button>
                  <button type="button" className="ghost-button" onClick={() => drafts.resolveDraft(index, 'discard')}>
                    {t('chat.discard_draft')}
                  </button>
                </footer>
              </article>
            ))}
            {showPending && pending && (
              <>
                <article className="chat-message user pending">
                  <header>
                    <strong>{t('chat.role_user')}</strong>
                  </header>
                  <p className="chat-question">{pending.question}</p>
                </article>
                <article className="chat-message assistant pending">
                  <header>
                    <strong>{t('chat.role_assistant')}</strong>
                  </header>
                  {pending.answer ? (
                    <>
                      <Markdown text={pending.answer} documentUrl={documentUrl} />
                      <p className="chat-thinking">
                        <span className="chat-thinking-dots" aria-hidden="true"><i /><i /><i /></span>
                        {t('chat.streaming')}
                      </p>
                    </>
                  ) : (
                    <p className="chat-thinking">
                      <span className="chat-thinking-dots" aria-hidden="true"><i /><i /><i /></span>
                      {t('chat.thinking')}
                    </p>
                  )}
                  <ChatSources sources={pending.sources} documentUrl={documentUrl} keyPrefix="pending" />
                </article>
              </>
            )}
          </div>
          <form
            className="chat-composer"
            onSubmit={(event) => {
              event.preventDefault();
              if (canSend) void run(setBusy, setError, sendMessage, t);
            }}
          >
            <div className="wide chat-question-field">
              <div className="chat-question-heading">
                <label htmlFor={questionId}>{t('chat.question_label')}</label>
                <small id={questionHintId} className={questionLength > 4000 ? 'chat-length-error' : undefined}>
                  {questionLength < 3 ? t('chat.question_length') : `${questionLength} / 4000`}
                </small>
              </div>
              <textarea
                id={questionId}
                ref={questionRef}
                rows={2}
                placeholder={t('chat.placeholder')}
                value={question}
                onChange={(event) => editDraft({ question: event.target.value })}
                aria-invalid={(Boolean(question) && invalidLength) || undefined}
                aria-describedby={questionHintId}
                required
              />
            </div>
            <label>
              {t('chat.document_ids_label')}
              <input
                value={documentIds}
                onChange={(event) => editDraft({ documentIds: event.target.value })}
                aria-invalid={scopedIds === false || undefined}
                aria-describedby={scopedIds === null ? undefined : scopeHintId}
                placeholder="12, 98"
              />
            </label>
            <Button variant="primary" icon={<Send size={16} />} title={t('chat.send')} disabled={!canSend}>
              {pending ? t('chat.sending') : t('chat.send')}
            </Button>
            {scopedIds === false ? (
              <small className="chat-form-error wide" id={scopeHintId}>{t('chat.error_invalid_document_ids')}</small>
            ) : scopedIds && (
              <small className="field-hint wide chat-scope-hint" id={scopeHintId} tabIndex={0}>
                {t('chat.scope_documents', { ids: scopedIds.map((id) => `#${id}`).join(', ') })}
              </small>
            )}
          </form>
        </div>
      </div>
      {confirmDialog}
    </section>
  );
}

// The stored transcript is unchanged while the user types or the next
// answer streams in. Avoid re-parsing all previous answers on every token.
const ChatHistory = memo(function ChatHistory({ messages, documentUrl }: {
  messages: DocumentChatMessage[];
  documentUrl: DocumentUrl;
}) {
  const { t } = useI18n();
  if (!messages.length) return null;
  return (
    <div className="chat-history">
      {messages.map((message) => (
        <article className={`chat-message ${message.role}`} key={message.id}>
          <header>
            <strong>{t(`chat.role_${message.role}`)}</strong>
            {message.model && <span>{message.provider} / {message.model}</span>}
          </header>
          {message.role === 'assistant' ? (
            <Markdown text={message.content} documentUrl={documentUrl} />
          ) : (
            <p className="chat-question">{message.content}</p>
          )}
          <ChatSources sources={message.sources} documentUrl={documentUrl} keyPrefix={message.id} />
        </article>
      ))}
    </div>
  );
});

/**
 * Stored/streamed sources (#449): a link to the Paperless document when the
 * browser-facing Paperless URL is known, plus the retrieved snippet. The
 * browser only follows the link; it never fetches from Paperless itself.
 */
function ChatSources({
  sources,
  documentUrl,
  keyPrefix
}: {
  sources: DocumentChatSource[];
  documentUrl: DocumentUrl;
  keyPrefix: string;
}) {
  const { t } = useI18n();
  if (sources.length === 0) return null;
  return (
    <div className="chat-sources">
      <strong className="chat-sources-title">{t('chat.sources')}</strong>
      {sources.map((source, index) => {
        const href = documentUrl(source.paperless_document_id);
        const label = `${t('chat.source_document', { id: source.paperless_document_id })}${source.title ? ` - ${source.title}` : ''}`;
        return (
          // The link sits next to (not inside) <summary>: interactive content
          // inside a summary is not reachable reliably by assistive tech.
          <div className="chat-source-row" key={`${keyPrefix}-${source.paperless_document_id}-${index}`}>
            <details>
              <summary>{label}</summary>
              <p>{source.snippet}</p>
            </details>
            {href && (
              <a
                className="chat-source-link"
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                title={t('chat.open_in_paperless', { id: source.paperless_document_id })}
                aria-label={t('chat.open_in_paperless', { id: source.paperless_document_id })}
              >
                <ExternalLink size={14} aria-hidden="true" />
              </a>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function parseDocumentIds(value: string): number[] | null | false {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ids = new Set<number>();
  for (const part of trimmed.split(',')) {
    const id = parseDocumentId(part);
    if (id === null) return false;
    ids.add(id);
    if (ids.size > 50) return false;
  }
  return [...ids];
}

function chatTitleFromQuestion(question: string) {
  const chars = Array.from(question);
  return chars.length > 70 ? `${chars.slice(0, 67).join('')}...` : question;
}
