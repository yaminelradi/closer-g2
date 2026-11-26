import { config } from './config.js';

type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

interface AskOpts {
  model: string;
  system: string;
  user: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** "off" for short, latency-sensitive replies. Omit to let the model think (adaptive). */
  thinking?: 'off';
  effort?: Effort;
}

/**
 * Current models think by default, and thinking counts toward max_tokens. How to turn it
 * off differs per model family, and some can't turn it off at all:
 * - Sonnet 5.5: { type: "between_tools" } ("disabled" is a 400)
 * - Opus 5.5 / Fable / Mythos: always on, so drop to low effort instead
 * - Haiku 5.5 and others: { type: "disabled" } (valid at effort high or below)
 */
function thinkingOff(model: string): { thinking?: { type: string }; effort?: Effort } {
  if (model.startsWith('claude-sonnet-5-5')) return { thinking: { type: 'between_tools' } };
  if (/^claude-(opus-5-5|fable|mythos)/.test(model)) return { effort: 'low' };
  return { thinking: { type: 'disabled' } };
}

/** Calls the Claude Messages API and returns the first JSON object in the reply. */
export async function askClaudeJson<T>(opts: AskOpts): Promise<T> {
  const off = opts.thinking === 'off' ? thinkingOff(opts.model) : {};
  const effort = opts.effort ?? off.effort;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15000);
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.anthropicKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: opts.model,
        max_tokens: opts.maxTokens ?? 1024,
        system: opts.system,
        messages: [{ role: 'user', content: opts.user }],
        ...(off.thinking ? { thinking: off.thinking } : {}),
        ...(effort ? { output_config: { effort } } : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Claude API ${res.status}: ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as { stop_reason?: string; content: { type: string; text?: string }[] };
    const text = data.content.filter((c) => c.type === 'text').map((c) => c.text).join('');
    if (!text) throw new Error(`Claude returned no text (stop_reason: ${data.stop_reason})`);
    return parseJson<T>(text);
  } finally {
    clearTimeout(timer);
  }
}

export function parseJson<T>(text: string): T {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(`No JSON in reply: ${text.slice(0, 200)}`);
  return JSON.parse(text.slice(start, end + 1)) as T;
}
