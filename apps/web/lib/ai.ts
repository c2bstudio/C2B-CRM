import { useCallback, useEffect, useRef, useState } from 'react';
import type { AiAnswer, AiSettings, AskAiInput } from '@c2b/schemas';
import { api, ApiFailure } from './api';
import { errorMessage } from './save';
import { useSession } from './session';
import { uuidv7 } from './uuid';

type Question = AskAiInput extends infer Q ? Q extends { id: string } ? Omit<Q, 'id'> : never : never;

/** Our server is done with the question. After anything else the same id is asked again, or it could be paid twice. */
const OVER = new Set(['ai_down', 'ai_no_answer', 'ai_spent', 'id_taken']);

/**
 * Ids by person and question: an answer that got lost on its way, or came when nobody was looking any more, is asked for
 * again under the same id, and paid once. Kept outside the screens, so leaving one and coming back does not pay twice.
 */
const lost = new Map<string, string>();

/** The assistant for one screen. Show nothing where it is not `on`; its buttons wait while it is not `ready`. */
export function useAssistant(canWrite: boolean) {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [asking, setAsking] = useState<Question['kind'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { me } = useSession();
  const live = useRef(true);
  const looks = useRef(0);
  const look = useCallback(() => {
    const n = ++looks.current;
    // Everything works without it. Not known counts as not answering, so the next look is planned.
    api<AiSettings>('/v1/ai').then((s) => { if (live.current && n === looks.current) setSettings(s); }, () => { if (live.current && n === looks.current) setSettings((s) => s && { ...s, answering: false }); });
  }, []);
  useEffect(() => {
    live.current = true;
    if (canWrite) look();
    return () => { live.current = false; };
  }, [canWrite, look]);
  // It comes back by itself.
  useEffect(() => {
    if (!settings?.on || !settings.enabled || settings.answering) return;
    const t = setTimeout(look, 30_000);
    return () => clearTimeout(t);
  }, [settings, look]);

  /** Null when there is no answer, or nobody waits for it any more. */
  async function ask(question: Question): Promise<AiAnswer | null> {
    const key = JSON.stringify([me.user.id, question]);
    const id = lost.get(key) ?? uuidv7();
    lost.set(key, id);
    // An answer that comes late, for a screen that was left, does not take the id of a newer question.
    const over = () => { if (lost.get(key) === id) lost.delete(key); };
    setAsking(question.kind);
    setError(null);
    try {
      const answer = await api<AiAnswer>('/v1/ai/ask', { method: 'POST', body: { ...question, id } });
      if (!live.current) return null;
      over();
      return answer;
    } catch (err) {
      if (err instanceof ApiFailure && OVER.has(err.code)) over();
      if (live.current) {
        setError(errorMessage(err));
        look(); // it may be resting now, whatever this answer said
      }
      return null;
    } finally {
      if (live.current) setAsking(null);
    }
  }
  const on = canWrite && !!settings?.on && settings.enabled;
  return { on, ready: on && settings.answering, clearError: () => setError(null), pricePaise: settings?.pricePaise ?? 0, asking, error, ask };
}
