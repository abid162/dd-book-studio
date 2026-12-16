/** USD per 1M tokens. Editable in Settings (stored server-side; these are the defaults). */
export interface ModelPrice { input: number; output: number; cache_read: number; cache_write: number }

export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
};

export const MODELS = Object.keys(DEFAULT_PRICES);

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

export function costUsd(usage: Usage, price: ModelPrice): number {
  const m = 1_000_000;
  return (
    (usage.input_tokens * price.input) / m +
    (usage.output_tokens * price.output) / m +
    ((usage.cache_read_input_tokens ?? 0) * price.cache_read) / m +
    ((usage.cache_creation_input_tokens ?? 0) * price.cache_write) / m
  );
}
