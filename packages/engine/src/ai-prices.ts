// What the outside AI models cost, to show next to each model. The services' model lists carry no prices, so this is a table kept by hand
// from the services' own pricing pages (read on PRICES_AS_OF). It is ONLY for showing an estimate: nothing here decides or limits anything,
// and a model that is not in the table is shown as "price not known" rather than guessed. Prices change: the screen says when these were read
// and links the service's own page. Standard tier, US dollars per million tokens.
import type { CloudProvider } from './ai-cloud.ts';

export const PRICES_AS_OF = '2026-12-06';
export type Price = { in: number; out: number };

const ANTHROPIC: Record<string, Price> = {
  'claude-fable-5-2': { in: 8, out: 40 }, 'claude-mythos-5-2': { in: 8, out: 40 },
  'claude-fable-5-1': { in: 10, out: 50 }, 'claude-mythos-5-1': { in: 10, out: 50 },
  'claude-fable-5': { in: 10, out: 50 }, 'claude-mythos-5': { in: 10, out: 50 },
  'claude-opus-5-5': { in: 4, out: 20 }, 'claude-opus-5': { in: 5, out: 25 },
  'claude-opus-4-8': { in: 5, out: 25 }, 'claude-opus-4-7': { in: 5, out: 25 }, 'claude-opus-4-6': { in: 5, out: 25 }, 'claude-opus-4-5': { in: 5, out: 25 },
  'claude-opus-4-1': { in: 15, out: 75 }, 'claude-opus-4': { in: 15, out: 75 },
  'claude-sonnet-5-5': { in: 2, out: 10 }, 'claude-sonnet-5': { in: 2, out: 10 },
  'claude-sonnet-4-6': { in: 3, out: 15 }, 'claude-sonnet-4-5': { in: 3, out: 15 }, 'claude-sonnet-4': { in: 3, out: 15 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5 }, // prompts over 100,000 tokens cost more; a batch of bank lines is far smaller
  'claude-haiku-4-5': { in: 1, out: 5 },
};
const OPENAI: Record<string, Price> = {
  'gpt-6.2-astra': { in: 8, out: 40 }, 'gpt-6.2-sol': { in: 2, out: 10 }, 'gpt-6-astra': { in: 10, out: 50 }, 'gpt-6.1-sol': { in: 2, out: 10 },
  'gpt-6.1-terra': { in: 1, out: 5 }, 'gpt-6-luna': { in: 0.1, out: 0.5 }, 'gpt-6-sol': { in: 2, out: 10 },
  'gpt-5.6-sol': { in: 5, out: 30 }, 'gpt-5.6-terra': { in: 2, out: 12 }, 'gpt-5.6-luna': { in: 0.2, out: 1.2 },
  'gpt-5.5': { in: 5, out: 30 }, 'gpt-5.5-pro': { in: 30, out: 180 }, 'gpt-5.4': { in: 2.5, out: 15 }, 'gpt-5.4-pro': { in: 30, out: 180 },
  'gpt-5.4-mini': { in: 0.75, out: 4.5 }, 'gpt-5.4-nano': { in: 0.2, out: 1.25 },
  'gpt-5.2': { in: 1.75, out: 14 }, 'gpt-5.2-pro': { in: 21, out: 168 }, 'gpt-5.1': { in: 1.25, out: 10 },
  'gpt-5': { in: 1.25, out: 10 }, 'gpt-5-mini': { in: 0.25, out: 2 }, 'gpt-5-nano': { in: 0.05, out: 0.4 }, 'gpt-5-pro': { in: 15, out: 120 },
  'gpt-4.1': { in: 2, out: 8 }, 'gpt-4.1-mini': { in: 0.4, out: 1.6 }, 'gpt-4o': { in: 2.5, out: 10 }, 'gpt-4o-mini': { in: 0.15, out: 0.6 },
  'o3': { in: 2, out: 8 }, 'o3-pro': { in: 20, out: 80 },
};

/** A model id without its date or "latest" suffix, so "gpt-4.1-mini-2025-04-14" and "claude-haiku-4-5-20251001" find their price. */
const base = (id: string) => id.toLowerCase().replace(/-(latest|\d{8}|\d{4}-\d{2}-\d{2})$/, '');

export function priceOf(provider: CloudProvider, model: string): Price | null {
  return (provider === 'anthropic' ? ANTHROPIC : OPENAI)[base(model)] ?? null;
}

// One batch of 20 bank lines is roughly: the instructions and the chart of accounts (about 800 tokens) plus about 40 tokens a line going in,
// and about 28 tokens a line coming back. That is about 8,000 tokens in and 2,800 out per 100 lines. A rough figure, said to be rough.
export const TOKENS_PER_100_LINES = { in: 8_000, out: 2_800 };
export const per100Lines = (p: Price) => (p.in * TOKENS_PER_100_LINES.in + p.out * TOKENS_PER_100_LINES.out) / 1_000_000;

/** What the screen shows for a model list: each model's price per million tokens (or null) and the estimated cost of 100 bank lines. */
export function priceList(provider: CloudProvider, models: string[]) {
  const prices: Record<string, { in: number; out: number; per100: number } | null> = {};
  for (const m of models) { const p = priceOf(provider, m); prices[m] = p ? { ...p, per100: per100Lines(p) } : null; }
  return prices;
}

/** The cheapest model of those with a known price (for the estimated cost of bank lines); the earlier one in the list wins a tie, and the list is newest first. Null when none is priced. */
export function cheapestOf(provider: CloudProvider, models: string[]): string | null {
  let best: { id: string; cost: number } | null = null;
  for (const id of models) { const p = priceOf(provider, id); if (p && (!best || per100Lines(p) < best.cost)) best = { id, cost: per100Lines(p) }; }
  return best?.id ?? null;
}
