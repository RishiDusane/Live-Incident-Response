export const BUG_MODES = ['double-join', 'fake-live', 'wrong-drone', 'replay-dupe', 'leak'] as const;

export type BugMode = (typeof BUG_MODES)[number];

export function parseBugMode(value: string | undefined): BugMode | null {
  if (!value) return null;
  const mode = BUG_MODES.find((candidate) => candidate === value);
  if (!mode) throw new Error(`BUG must be empty or one of: ${BUG_MODES.join(', ')}`);
  return mode;
}
