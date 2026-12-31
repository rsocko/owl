import { humanize, type CoverageState } from './documentSources';

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Document Coverage could not complete the request.';
}

export function stateLabel(state: CoverageState): string {
  if (state === 'due_soon') return 'Available soon';
  if (state === 'fulfilled_late') return 'Fulfilled late';
  if (state === 'skipped') return 'Skipped by operator';
  if (state === 'unmonitored') return 'Unmonitored';
  return humanize(state);
}
