// Unsent chat text, kept per conversation so leaving a chat never loses what was typed.
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const local = (): Storage | null => { try { return localStorage; } catch { return null; } };

/** `scope` names the conversation: a chat session id, or `task:<id>` for an agent. */
export const draftKey = (scope: string) => `plexus.draft.${scope}`;

export function readDraft(scope: string | null, store: Store | null = local()): string {
  if (!scope || !store) return '';
  try { return store.getItem(draftKey(scope)) ?? ''; } catch { return ''; }
}

/** Blank text clears the draft. */
export function saveDraft(scope: string | null, text: string, store: Store | null = local()): void {
  if (!scope || !store) return;
  try { text.trim() ? store.setItem(draftKey(scope), text) : store.removeItem(draftKey(scope)); } catch { /* storage full or blocked */ }
}

/** Includes orphan drafts from tasks/chats that were removed before the project. */
export function removeProjectDrafts(projectId: string, scopes: string[], store: Pick<Storage, 'length' | 'key' | 'removeItem'> | null = local()): void {
  if (!store) return;
  try {
    const keys = new Set([`plexus.chat.${projectId}`, ...scopes.map(draftKey)]);
    const chat = `plexus.draft.${projectId}-c`, task = `plexus.draft.task:${projectId}-T`;
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key && ((key.startsWith(chat) && /^[0-9a-f]{6}$/.test(key.slice(chat.length)))
        || (key.startsWith(task) && /^\d+$/.test(key.slice(task.length))))) keys.add(key);
    }
    for (const key of keys) store.removeItem(key);
  } catch { /* storage unavailable */ }
}

/**
 * A chat created here and left before anything was sent goes away, unless it holds a draft to come back to.
 * The server makes the final call: it keeps any chat with messages, and the last one.
 */
export const discardOnLeave = (sessionId: string | null, created: ReadonlySet<string>, store: Store | null = local()): boolean =>
  !!sessionId && created.has(sessionId) && !readDraft(sessionId, store).trim();
