import { readText } from './answer.js';

/** Asks Claude for words. It gets no tools: whatever it is told to do by what it reads, all it can do is answer. */

const MODEL = 'claude-opus-5-6';

export interface AiSetup { key: string; pricePaise: number }
/** Null, and the assistant off, until there is a key. */
export function aiSetup(env: NodeJS.ProcessEnv = process.env): AiSetup | null {
  const key = env.ANTHROPIC_API_KEY?.trim();
  if (!key) return null;
  const pricePaise = Number(env.AI_PRICE_PAISE?.trim() || 500);
  if (!Number.isSafeInteger(pricePaise) || pricePaise < 1) throw new Error('Invalid environment: AI_PRICE_PAISE must be a whole number of paise');
  return { key, pricePaise };
}

/** No answer. `down`: the next one would not get one either. */
export class AiTrouble extends Error {
  constructor(message: string, readonly down: boolean) { super(message); }
}

export interface AiQuestion { task: string; data: unknown; schema?: object }
export async function askAi(setup: AiSetup, q: AiQuestion, go: typeof fetch = fetch): Promise<string> {
  let res: Response;
  let body: { stop_reason?: string; content?: { type: string; text?: string }[] };
  try {
    res = await go('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': setup.key, 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
      body: JSON.stringify({
        model: MODEL, max_tokens: 4000, system: q.task, fallbacks: 'default',
        output_config: { effort: 'low', ...(q.schema && { format: { type: 'json_schema', schema: q.schema } }) },
        messages: [{ role: 'user', content: JSON.stringify(q.data) }],
      }),
      signal: AbortSignal.timeout(60_000),
      redirect: 'error',
    });
    if (!res.ok) throw new AiTrouble(`Claude answered ${res.status}`, res.status !== 400 && res.status !== 413);
    body = JSON.parse(await readText(res)) as typeof body;
  } catch (err) {
    throw err instanceof AiTrouble ? err : new AiTrouble('Claude did not answer', true);
  }
  // Anything else is cut short, refused, or not what was asked for.
  if (body.stop_reason !== 'end_turn') throw new AiTrouble(`Claude stopped: ${body.stop_reason}`, false);
  const text = (body.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('').trim();
  if (!text) throw new AiTrouble('Claude said nothing', false);
  return text;
}
