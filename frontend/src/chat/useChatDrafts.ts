import { useState } from 'react';
import { useUnsavedChangesGuard } from '../lib/unsavedChanges';

type ChatId = string | null;
type Draft = { question: string; documentIds: string };
type Conversation = Draft & { otherDrafts: Draft[] };
const EMPTY: Conversation = { question: '', documentIds: '', otherDrafts: [] };

function hasQuestion(draft?: Conversation) {
  return Boolean(draft?.question.trim() || draft?.otherDrafts.length);
}

/**
 * Keep questions and their explicit document filter together while switching
 * conversations. null is the unsent conversation handed over from Inventory.
 * Nothing is written to browser storage.
 */
export function useChatDrafts(activeId: ChatId, initialDocumentIds: () => string) {
  const [drafts, setDrafts] = useState(() =>
    new Map<ChatId, Conversation>([[null, { ...EMPTY, documentIds: initialDocumentIds() }]])
  );
  const draft = drafts.get(activeId) ?? EMPTY;
  const unassigned = drafts.get(null);

  useUnsavedChangesGuard(Array.from(drafts.values()).some(hasQuestion));

  function update(id: ChatId, changes: Partial<Draft>) {
    setDrafts((current) => new Map(current).set(id, { ...(current.get(id) ?? EMPTY), ...changes }));
  }

  function attachToCreated(id: string) {
    setDrafts((current) => {
      const pending = current.get(null);
      if (!pending) return current;
      const next = new Map(current);
      next.delete(null);
      return next.set(id, pending);
    });
  }

  function discard(id: string) {
    setDrafts((current) => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }

  function restore(id: ChatId, sent: Draft) {
    setDrafts((current) => {
      const latest = current.get(id) ?? EMPTY;
      // The user can continue composing or change document IDs while waiting.
      // Never pair the failed question with the next one's document filter.
      const changed = latest.question || latest.documentIds !== sent.documentIds;
      return new Map(current).set(id, changed
        ? { ...latest, otherDrafts: [...latest.otherDrafts, sent] }
        : { ...latest, ...sent });
    });
  }

  function resolveDraft(index: number, action: 'use' | 'discard') {
    setDrafts((current) => {
      const latest = current.get(activeId);
      if (!latest?.otherDrafts[index]) return current;
      const otherDrafts = [...latest.otherDrafts];
      const [selected] = otherDrafts.splice(index, 1);
      if (action === 'use' && latest.question.trim()) {
        otherDrafts.push({ question: latest.question, documentIds: latest.documentIds });
      }
      return new Map(current).set(activeId, { ...(action === 'use' ? selected : latest), otherDrafts });
    });
  }

  return {
    draft, update, attachToCreated, discard, restore, resolveDraft,
    hasQuestion: (id: string) => hasQuestion(drafts.get(id)),
    showUnassigned: activeId !== null && (hasQuestion(unassigned) || Boolean(unassigned?.documentIds.trim()))
  };
}
