// Models and effort levels shared by the reader's picker and Settings (same `model` / `effort` keys).
export const MODELS = [
  { id: 'opus', name: 'Opus 5.5', label: 'Deep', note: 'Opus 5.5 · deepest, slowest' },
  { id: 'sonnet', name: 'Sonnet 5.5', label: 'Balanced', note: 'Sonnet 5.5' },
  { id: 'haiku', name: 'Haiku 5.5', label: 'Fast', note: 'Haiku 5.5 · fastest' },
];
export const EFFORTS = [
  { id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' },
  { id: 'xhigh', name: 'Extra high' }, { id: 'max', name: 'Max' },
];
