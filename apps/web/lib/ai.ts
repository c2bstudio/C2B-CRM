import { useEffect, useRef, useState } from 'react';
import type { AiAnswer, AiSettings, AskAiInput } from '@c2b/schemas';
import { api, ApiFailure } from './api';
import { errorMessage } from './save';
import { uuidv7 } from './uuid';

type Question = AskAiInput extends infer Q ? Q extends { id: string } ? Omit<Q, 'id'> : never : never;

/** The assistant for one screen. `ready` is false where it is off or does not answer: show nothing then. */
export function useAssistant(canWrite: boolean) {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [asking, setAsking] = useState<Question['kind'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** An answer that got lost on its way is asked for again under the same id, and paid once. */
  const lost = useRef({ key: '', id: '' });
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    if (canWrite) api<AiSettings>('/v1/ai').then((s) => { if (live.current) setSettings(s); }, () => {}); // everything works without
    return () => { live.current = false; };
  }, [canWrite]);

  /** Null when there is no answer, or nobody waits for it any more. */
  async function ask(question: Question): Promise<AiAnswer | null> {
    const key = JSON.stringify(question);
    if (lost.current.key !== key) lost.current = { key, id: uuidv7() };
    setAsking(question.kind);
    setError(null);
    try {
      const answer = await api<AiAnswer>('/v1/ai/ask', { method: 'POST', body: { ...question, id: lost.current.id } });
      lost.current = { key: '', id: '' };
      return live.current ? answer : null;
    } catch (err) {
      if (err instanceof ApiFailure) lost.current = { key: '', id: '' }; // the server said no: next time is a new question
      if (live.current) setError(errorMessage(err));
      return null;
    } finally {
      if (live.current) setAsking(null);
    }
  }
  return { ready: canWrite && !!settings?.on && settings.enabled && settings.answering, pricePaise: settings?.pricePaise ?? 0, asking, error, ask };
}
