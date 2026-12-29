import { ApiError } from './api';

export function isRejectedSeriesSetup(error: unknown): error is ApiError {
  if (!(error instanceof ApiError) || ![404, 409].includes(error.status) || !error.details || typeof error.details !== 'object') return false;
  const details = error.details as { error?: { code?: unknown }; detail?: { code?: unknown } };
  return (details.error?.code ?? details.detail?.code) === 'series_setup_rejected';
}
