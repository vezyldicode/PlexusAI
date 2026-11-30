// Unsent chat text, kept per conversation so leaving a chat never loses what was typed.
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const local = (): Store | null => { try { return localStorage; } catch { return null; } };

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

/**
 * A chat created here and left before anything was sent goes away, unless it holds a draft to come back to.
 * The server makes the final call: it keeps any chat with messages, and the last one.
 */
export const discardOnLeave = (sessionId: string | null, created: ReadonlySet<string>, store: Store | null = local()): boolean =>
  !!sessionId && created.has(sessionId) && !readDraft(sessionId, store).trim();
