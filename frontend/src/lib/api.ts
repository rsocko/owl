/**
 * Lightweight API client for the OWL Document IQ FastAPI backend.
 * In dev, Vite proxies /api and /health to http://localhost:8001 (see vite.config.ts).
 * In production the built frontend is served by the same FastAPI app, so relative
 * paths just work.
 */

import type { RecognitionConflict, RecognitionReview } from './documentSources';
import type { SeriesBrowsePage } from './documentSources';
import type { DocumentAction } from './documentActions';
import { streamCheckExtraction, type CheckExtractionProgress } from './checkExtraction';
import type { CheckExtractionResult } from '../components/document-workspace/documentDetailsModel';

export interface DocumentDeletionImpact {
  series: string[];
  periods: { series_name: string; period_key: string; is_primary: boolean; is_only: boolean }[];
}

export interface DuplicateMatch {
  document_id: number;
  title: string | null;
  document_date: string | null;
  reasons: string[];
  actions: Array<{ action_id: number; action_type: string; title: string; status: string }>;
}

export interface PaymentScanPreview {
  preview_digest: string;
  eligible_count: number;
  requested_count: number | null;
  source: string;
  batch_size: number;
  message: string;
}

export interface PaymentScanStatus {
  run_id: string;
  status: 'queued' | 'running' | 'waiting' | 'completed';
  counts: { total: number; pending: number; running: number; completed: number; skipped: number; failed: number };
  retry_after: string | null;
  failures: Array<{ action_id: number; status: string; code: string | null }>;
}

export interface HistoricalPaymentScanScope {
  created_after: string;
  created_before: string;
  currency: string;
  after_id: number | null;
}

export interface HistoricalPaymentScanPreview {
  preview_digest: string;
  candidates: Array<{ document_id: number; title: string | null }>;
  examined_count: number;
  skipped: { open_payment: number; checking: number; previous_check: number; insufficient_metadata: number };
  has_more: boolean;
  next_after_id: number | null;
}

export interface HistoricalPaymentScanStatus extends Omit<PaymentScanStatus, 'failures'> {
  scope: HistoricalPaymentScanScope & { next_after_id: number | null };
  failures: Array<{ document_id: number; status: string; code: string | null }>;
  documents: Array<{ document_id: number; status: string; needs_review: boolean }>;
}

export class ApiError extends Error {
  status: number;
  details?: unknown;
  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }

}

export type LinkType = 'duplicate' | 'supersedes' | 'follows' | 'supports' | 'related' | 'none';

export interface DocumentLink {
  link_type: LinkType;
  /** Primary copy for a duplicate; otherwise the newer, follow-up, or supporting document. */
  source_document_id: number | null;
  pair: { id: string; status: string; similarity_score: number } | null;
  /** Set when the link was saved but Paperless could not be updated. */
  projection_error?: string | null;
}

export type ComparisonSaveField = 'account_identifier' | 'invoice_number' | 'document_amount' | 'document_due_date' | 'document_date';

export interface ComparisonPageValues {
  amount: string | null;
  date: string | null;
  due_date?: string | null;
  account_number?: string | null;
  invoice_number?: string | null;
  description: string;
}

export interface ComparisonAnalysis {
  result: {
    assessment: 'possibly_same' | 'different' | 'uncertain';
    duplicate_confidence?: number | null;
    image_match?: 'identical' | 'different' | 'uncertain' | null;
    explanation: string;
    first: ComparisonPageValues;
    second: ComparisonPageValues;
  };
  page_counts: number[];
  page_limit: number;
  analyzed_at: string;
  corrected_fields: { first: ComparisonSaveField[]; second: ComparisonSaveField[] };
}

export interface DocumentSummaryModel {
  document_id: number | string;
  title?: string | null;
  correspondent?: string | null;
  document_type?: string | null;
  document_date?: string | null;
  date_label?: string | null;
  tags?: string[];
  account_identifier_display?: string | null;
  patient_name?: string | null;
}

export interface PaperlessDocumentMetadata {
  id: number;
  title?: string;
  paperless_url?: string | null;
  preview_url?: string;
}

export interface BulkCustomField {
  id: number;
  name: string;
  data_type: string | null;
  editable: boolean;
  is_account_identifier: boolean;
  options: Array<{ id: number | string; label: string }>;
}

export type PaperlessBulkEdit =
  | { document_ids: number[]; method: 'set_correspondent' | 'set_document_type' | 'set_storage_path' | 'add_tag' | 'remove_tag'; value: number | null }
  | { document_ids: number[]; method: 'remove_custom_field'; value: number }
  | { document_ids: number[]; method: 'set_custom_field'; value: number; custom_value: string | number | boolean | number[]; identifier_class?: import('./accountIdentifier').AccountIdentifierClass };

export type MonarchDeliveryState =
  | 'not_submitted'
  | 'submitting'
  | 'unknown'
  | 'processing'
  | 'acknowledged'
  | 'retryable'
  | 'failed'
  | 'blocked_recovery';

export interface MonarchDeliveryResult {
  schema_version: '1.0';
  delivery_ref: string;
  state: MonarchDeliveryState;
  attempt_count: number;
  reason_code?: string | null;
  can_send: boolean;
  can_reconcile: boolean;
  can_retry: boolean;
  display_tag_pending: boolean;
  acknowledged: boolean;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  });
  if (!res.ok) {
    let details: unknown;
    try {
      details = await res.json();
    } catch {
      details = undefined;
    }
    const message =
      (details as { detail?: { message?: string } } | undefined)?.detail?.message ||
      (details as { error?: { message?: string } } | undefined)?.error?.message ||
      `Request to ${path} failed with ${res.status}`;
    throw new ApiError(message, res.status, details);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export const api = {
  get: <T,>(path: string, signal?: AbortSignal) => request<T>(path, { signal }),
  post: <T,>(path: string, body?: unknown, signal?: AbortSignal) =>
    request<T>(path, { method: 'POST', body: body !== undefined ? JSON.stringify(body) : undefined, signal }),
  patch: <T,>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PATCH', body: body !== undefined ? JSON.stringify(body) : undefined }),
  put: <T,>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PUT', body: body !== undefined ? JSON.stringify(body) : undefined }),
  delete: <T,>(path: string, body?: unknown) =>
    request<T>(path, { method: 'DELETE', body: body !== undefined ? JSON.stringify(body) : undefined }),
};

// ---- Known endpoint helpers (see backend routers under api/routers/) ----
export const endpoints = {
  imports: {
    status: () => api.get<{ configured: boolean; available: boolean; last_synced_at: string | null }>('/api/imports/status'),
    list: (params = '') => api.get<import('./paperlessImports').PaperlessImportsPage>(`/api/imports${params ? `?${params}` : ''}`),
    detail: (id: string) => api.get<import('./paperlessImports').PaperlessImport>(`/api/imports/${encodeURIComponent(id)}`),
    sync: () => api.post('/api/imports/sync'),
    dismiss: (id: string) => api.post<import('./paperlessImports').PaperlessImport>(`/api/imports/${encodeURIComponent(id)}/dismiss`),
    restore: (id: string) => api.post<import('./paperlessImports').PaperlessImport>(`/api/imports/${encodeURIComponent(id)}/restore`),
  },
  health: () => api.get('/health'),
  status: () => api.get('/api/status'),
  stats: () => api.get('/api/stats'),
  documentGroups: {
    list: (correspondentId?: number, excludeDocumentId?: number) => api.get<import('./documentGroups').GroupCatalog>(
      `/api/document-groups${correspondentId == null ? '' : `?correspondent_id=${correspondentId}${excludeDocumentId == null ? '' : `&exclude_document_id=${excludeDocumentId}`}`}`,
    ),
    settings: (rootTagId: number | null) => api.put<{ root_tag_id: number | null }>(
      '/api/document-groups/settings', { root_tag_id: rootTagId },
    ),
    detail: (tagId: number) => api.get<import('./documentGroups').GroupDetail>(`/api/document-groups/${tagId}`),
    register: (tagId: number) => api.post<import('./documentGroups').DocumentGroup>('/api/document-groups', { tag_id: tagId }),
    create: (name: string, parentId: number | null) =>
      api.post<import('./documentGroups').DocumentGroup>('/api/document-groups/create', { name, parent_id: parentId }),
    status: (tagId: number, status: 'open' | 'closed', revision: number, subgroups: Array<{ tag_id: number; revision: number }> = []) =>
      api.put(`/api/document-groups/${tagId}/status`, { status, revision, subgroups }),
    matching: (tagId: number) => api.get<{ matching_algorithm: number; writes_enabled: boolean }>(`/api/document-groups/${tagId}/matching`),
    disableMatching: (tagId: number, expectedAlgorithm: number) =>
      api.put(`/api/document-groups/${tagId}/matching`, { expected_algorithm: expectedAlgorithm }),
  },
  documentViews: {
    list: () => api.get('/api/document-views'),
    browseCatalog: () => api.get('/api/document-views/browse/catalog'),
    browseDocuments: (query: string) => api.get(`/api/document-views/browse/documents?${query}`),
    browseSeriesDocuments: (seriesId: string, page: number, options?: {
      pageSize: number; ordering: string; search: string;
      membershipRevision: number; documentIds?: number[]; availability?: 'available' | 'unavailable';
      signal?: AbortSignal;
    }) => api.post<SeriesBrowsePage>(
      `/api/document-views/browse/documents?${new URLSearchParams({
        series: seriesId, page: String(page), page_size: String(options?.pageSize ?? 100),
        ...(options ? { ordering: options.ordering, ...(options.search.trim() ? { search: options.search.trim() } : {}) } : {}),
      })}`,
      options ? { membership_revision: options.membershipRevision, document_ids: options.documentIds,
        availability: options.availability } : undefined,
      options?.signal,
    ),
    browseStoragePaths: () => api.get<Array<{ id: number; name: string }>>('/api/document-views/browse/storage-paths'),
    bulkCustomFields: () => api.get<{ custom_fields: BulkCustomField[] }>('/api/document-views/browse/bulk-custom-fields'),
    bulkEdit: (body: PaperlessBulkEdit) =>
      api.post<{ task_id: string } | { status: 'completed' }>('/api/document-views/browse/bulk-edit', body),
    bulkEditTask: (taskId: string) =>
      api.get<{ status: 'pending' | 'success' | 'failure' | 'revoked' }>(`/api/document-views/browse/bulk-edit/task?task_id=${encodeURIComponent(taskId)}`),
    browseIndicators: (documentIds: number[]) =>
      api.post<{ needs_attention: number[] }>('/api/document-views/browse/indicators', { document_ids: documentIds }),
    browseObligations: (documentIds: number[], signal?: AbortSignal) =>
      api.post<{ obligations: Record<string, Record<string, string>> }>('/api/document-views/browse/obligations', { document_ids: documentIds }, signal),
    browseGroupingValues: (documentIds: number[], groupBy: 'obligation' | 'review_state') =>
      api.post<{ values: Record<string, { key: string; label: string }> }>('/api/document-views/browse/grouping-values', {
        document_ids: documentIds,
        group_by: groupBy,
      }),
    previewView: (body: unknown) => api.post('/api/document-views/browse/views/preview', body),
    createView: (body: unknown) => api.post('/api/document-views/browse/views', body),
    updateView: (id: number, body: unknown) => api.put(`/api/document-views/browse/views/${id}`, body),
    groups: () => api.get('/api/document-views/browse/groups'),
    saveGroups: (body: unknown) => api.put('/api/document-views/browse/groups', body),
    customFields: () => api.get('/api/document-views/browse/custom-fields'),
    fieldSettings: () => api.get('/api/document-views/browse/field-settings'),
    saveFieldSettings: (body: unknown) => api.put('/api/document-views/browse/field-settings', body),
  },
  paperlessHealth: () => api.get('/api/paperless/health'),
  settings: {
    get: () => api.get<{
      llm_base_url?: string | null;
      llm_model?: string | null;
      write_to_paperless?: boolean | null;
      covered_date_ai_enabled?: boolean | null;
      investigations_enabled?: boolean | null;
      paperless_url?: string | null;
      ollama_url?: string | null;
      ollama_model?: string | null;
    }>('/api/settings'),
    update: (body: {
      llm_model?: string;
      llm_base_url?: string;
      write_to_paperless?: boolean;
      covered_date_ai_enabled?: boolean;
      investigations_enabled?: boolean;
    }) => api.put('/api/settings', body),
  },
  currencySettings: {
    get: () => api.get<{ default_currency: string }>('/api/currency-settings'),
    update: (defaultCurrency: string) => api.put<{ default_currency: string }>(
      '/api/currency-settings', { default_currency: defaultCurrency },
    ),
  },
  viewerSettings: {
    get: () => api.get<{ default_pdf_viewer: 'browser' | 'owl' }>('/api/viewer-settings'),
    update: (defaultPdfViewer: 'browser' | 'owl') => api.put<{ default_pdf_viewer: 'browser' | 'owl' }>(
      '/api/viewer-settings', { default_pdf_viewer: defaultPdfViewer },
    ),
  },
  sourceCategoryTags: {
    get: () => api.get<{
      tag_ids: number[];
      tags: Array<{ id: number; name: string }>;
      available: boolean;
      error?: string;
    }>('/api/correspondent-category-tags'),
    update: (tagIds: number[]) => api.put<{
      tag_ids: number[];
      tags: Array<{ id: number; name: string }>;
      available: boolean;
    }>('/api/correspondent-category-tags', { tag_ids: tagIds }),
  },
  llm: {
    test: (body: unknown) => api.post('/api/llm/test', body),
    models: () => api.get('/api/llm/models'),
  },
  statements: {
    discoveryStreamUrl: '/api/statements/discovery/stream',
    recommendationsStreamUrl: (asOf: string) => `/api/statements/recommendations/stream?as_of=${asOf}`,
    providerOverrides: () => api.get('/api/statements/providers/overrides'),
    setProviderOverride: (key: string, body: unknown) => api.post(`/api/statements/providers/${key}/override`, body),
    clearProviderOverride: (key: string) => api.delete(`/api/statements/providers/${key}/override`),
    externalCandidateConnection: () => api.get('/api/statements/external-candidates/connection'),
    updateExternalCandidateConnection: (body: unknown) =>
      api.put('/api/statements/external-candidates/connection', body),
    deleteExternalCandidateConnection: () =>
      api.delete('/api/statements/external-candidates/connection'),
    testExternalCandidateConnection: () =>
      api.post('/api/statements/external-candidates/connection/test'),
    syncExternalCandidates: () => api.post('/api/statements/external-candidates/sync'),
    documentPreview: (docId: string) => `/api/statements/documents/${docId}/preview`,
    documentThumb: (docId: string) => `/api/statements/documents/${docId}/thumb`,
    // Series grouping
    series: (params?: string) => api.get(`/api/statements/series${params ? `?${params}` : ''}`),
    seriesDetail: (id: string) => api.get(`/api/statements/series/${id}`),
    seriesTimeline: (id: string) => api.get(`/api/statements/series/${id}/timeline`),
    seriesSplit: (id: string, body: { document_ids: string[]; new_series_name: string; account_identifier?: string }) =>
      api.post(`/api/statements/series/${id}/split`, body),
    seriesMerge: (body: { source_series_id: string; target_series_id: string }) =>
      api.post('/api/statements/series/merge', body),
    seriesReassign: (id: string, body: { document_id: string; target_series_id: string }) =>
      api.post(`/api/statements/series/${id}/reassign`, body),
    seriesRename: (id: string, body: { name?: string; account_identifier?: string }) =>
      api.post(`/api/statements/series/${id}/rename`, body),
    candidateExcludeDocument: (id: string, documentId: string) =>
      api.post(`/api/statements/series/${id}/candidate-documents/${documentId}/exclude`),
    candidateRestoreDocument: (id: string, documentId: string) =>
      api.delete(`/api/statements/series/${id}/candidate-documents/${documentId}/exclude`),
    candidateConfirm: (id: string) => api.post(`/api/statements/series/${id}/confirm`),
    candidateSplit: (id: string, body: { document_ids: number[]; new_candidate_name: string }) =>
      api.post(`/api/statements/series/${id}/candidate-split`, body),
    candidateMerge: (id: string, sourceId: string) =>
      api.post(`/api/statements/series/${id}/candidate-merge/${sourceId}`),
  },
  correspondentDesk: {
    get: (correspondentId: number) =>
      api.get<import('./documentSources').CorrespondentDesk>(`/api/sources/${correspondentId}/desk`),
    markStandalone: (correspondentId: number, documentId: number) =>
      api.put(`/api/sources/${correspondentId}/standalone-documents/${documentId}`),
    unmarkStandalone: (correspondentId: number, documentId: number) =>
      api.delete(`/api/sources/${correspondentId}/standalone-documents/${documentId}`),
    exclusions: (correspondentId: number) =>
      api.get<{ document_id: number }[]>(`/api/sources/${correspondentId}/series-analysis/document-exclusions`),
  },
  documentSources: {
    seriesContext: (documentId: number, signal?: AbortSignal) =>
      api.get(`/api/documents/${documentId}/series-context`, signal),
    seriesSuggestions: (documentId: number, signal?: AbortSignal, includeAlternatives = false, includeDecision = false) => {
      const params = new URLSearchParams();
      if (includeAlternatives) params.set('include_alternatives', 'true');
      if (includeDecision) params.set('include_decision', 'true');
      const query = params.toString();
      return api.get<import('./documentSources').SeriesSuggestions>(`/api/documents/${documentId}/series-suggestions${query ? `?${query}` : ''}`, signal);
    },
    markNotSeries: (documentId: number, fingerprint: string) =>
      api.put(`/api/documents/${documentId}/series-relevance`, { fingerprint }),
    clearNotSeries: (documentId: number) =>
      api.delete(`/api/documents/${documentId}/series-relevance`),
    dismissSeriesSuggestion: (documentId: number, seriesId: string, fingerprint: string) =>
      api.post(`/api/documents/${documentId}/series-suggestions/${encodeURIComponent(seriesId)}/dismiss`, { fingerprint }),
    confirmSeriesSuggestion: (documentId: number, seriesId: string, fingerprint: string) =>
      api.post<import('./documentSources').DocumentSeries>(`/api/documents/${documentId}/series-suggestions/${encodeURIComponent(seriesId)}/confirm`, { fingerprint }),
    recentSeriesDocuments: (seriesId: string, signal?: AbortSignal) =>
      api.get(`/api/series/${encodeURIComponent(seriesId)}/recent-documents`, signal),
    sync: () => api.post('/api/sources/sync'),
    list: (params?: string) => api.get(`/api/sources${params ? `?${params}` : ''}`),
    get: (correspondentId: number) => api.get(`/api/sources/${correspondentId}`),
    setCategory: (correspondentId: number, category: string | null) =>
      api.put<import('./documentSources').DocumentSource>(`/api/sources/${correspondentId}/category`, { category }),
    setMetadata: (correspondentId: number, body: { category: string | null; category_tag_id?: number | null; website_url: string | null; icon: string | null; expected_updated_at: string }) =>
      api.put<import('./documentSources').DocumentSource>(`/api/sources/${correspondentId}/metadata`, body),
    uploadCustomIcon: (correspondentId: number, expectedUpdatedAt: string, file: File) =>
      request<import('./documentSources').DocumentSource>(`/api/sources/${correspondentId}/custom-icon?expected_updated_at=${encodeURIComponent(expectedUpdatedAt)}`, {
        method: 'PUT', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' },
      }),
    searchLogo: (correspondentId: number) =>
      api.post<{ image: string }>(`/api/sources/${correspondentId}/logo-lookup`),
    websiteLookupSettings: () => api.get<{ enabled: boolean }>('/api/sources/website-lookup/settings'),
    setWebsiteLookupSettings: (enabled: boolean) => api.put<{ enabled: boolean }>('/api/sources/website-lookup/settings', { enabled }),
    websiteLookup: (correspondentId: number) => api.get<import('./documentSources').WebsiteLookup | null>(`/api/sources/${correspondentId}/website-lookup`),
    startWebsiteLookup: (correspondentId: number) => api.post(`/api/sources/${correspondentId}/website-lookup`),
    applyWebsiteLookup: (correspondentId: number, body: { lookup_id: string; expected_updated_at: string; use_category: boolean; use_icon: boolean }) =>
      api.post<import('./documentSources').DocumentSource>(`/api/sources/${correspondentId}/website-lookup/apply`, body),
    payeeSuggestions: (correspondentId: number) =>
      request<{ suggestions: import('./documentSources').PayeeSuggestion[]; limited: boolean; source_updated_at: string; dismissed: Array<{ candidate_id: string; basis: 'name_only' | 'linked_account'; display_hint: string }> }>(`/api/sources/${correspondentId}/payee-suggestions`, {
        cache: 'no-store',
      }),
    confirmPayeeSuggestion: (correspondentId: number, candidateId: string, body: { source_as_of: string; reviewed_at: string | null; source_updated_at: string; basis: 'name_only' | 'linked_account'; document_decision: 'documents_expected' | 'no_documents_expected' | null }) =>
      request(`/api/sources/${correspondentId}/payee-suggestions/${encodeURIComponent(candidateId)}/confirm`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store',
      }),
    dismissPayeeSuggestion: (correspondentId: number, candidateId: string, basis: 'name_only' | 'linked_account') =>
      request(`/api/sources/${correspondentId}/payee-suggestions/${encodeURIComponent(candidateId)}/dismiss`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ basis }), cache: 'no-store',
      }),
    restorePayeeSuggestion: (correspondentId: number, candidateId: string, basis: 'name_only' | 'linked_account') =>
      request(`/api/sources/${correspondentId}/payee-suggestions/${encodeURIComponent(candidateId)}/dismiss/${basis}`, {
        method: 'DELETE', cache: 'no-store',
      }),
    paperlessSettings: (correspondentId: number) =>
      api.get<import('./documentSources').PaperlessCorrespondentSettings>(`/api/sources/${correspondentId}/paperless-settings`),
    updatePaperlessSettings: (correspondentId: number, body: Omit<import('./documentSources').PaperlessCorrespondentSettings, 'revision' | 'writes_enabled'> & { expected_revision: string }) =>
      api.put<import('./documentSources').PaperlessCorrespondentSettings>(`/api/sources/${correspondentId}/paperless-settings`, body),
    documents: (correspondentId: number, includeOcr = true) => api.get(`/api/sources/${correspondentId}/documents${includeOcr ? '' : '?include_ocr=false'}`),
    documentDates: (correspondentId: number, signal?: AbortSignal) =>
      api.get<Array<{ id: number; created: string | null }>>(`/api/sources/${correspondentId}/document-dates`, signal),
    activity: (correspondentId: number) => api.get<import('./documentSources').CorrespondentActivity>(`/api/sources/${correspondentId}/activity`),
    setDisposition: (correspondentId: number, body: unknown) =>
      api.put(`/api/sources/${correspondentId}/disposition`, body),
    reopen: (correspondentId: number, body: unknown) =>
      api.post(`/api/sources/${correspondentId}/reopen`, body),
    getSeriesAnalysis: (correspondentId: number, signalId?: string) =>
      api.get(`/api/sources/${correspondentId}/series-analysis${signalId ? `?signal_id=${encodeURIComponent(signalId)}` : ''}`),
    analyzeSeries: (correspondentId: number, signalId?: string) =>
      api.post(`/api/sources/${correspondentId}/series-analysis`, signalId ? { signal_id: signalId } : {}),
    dismissSeriesCandidate: (correspondentId: number, documentIds: number[]) =>
      api.post(`/api/sources/${correspondentId}/series-analysis/dismiss`, { document_ids: documentIds }),
    series: (correspondentId?: number) =>
      api.get(`/api/series${correspondentId ? `?correspondent_id=${correspondentId}` : ''}`),
    seriesAssignments: (seriesId: string) =>
      api.get<import('./documentSources').SeriesDocumentAssignment[]>(`/api/series/${encodeURIComponent(seriesId)}/assignments`),
    dismissPeriodSuggestion: (seriesId: string, documentId: number, periodKey: string) =>
      api.post(`/api/series/${encodeURIComponent(seriesId)}/members/${documentId}/period-suggestions/${encodeURIComponent(periodKey)}/dismiss`, {}),
    allSeriesAssignments: () =>
      api.get<import('./documentSources').SeriesAssignmentHistory[]>('/api/series/assignments'),
    setupSeries: (body: unknown) => api.post('/api/series/setup', body),
    cancelSeriesSetup: (requestId: string) => api.post<void>(`/api/series/setup-requests/${encodeURIComponent(requestId)}/cancel`),
    checkSeriesSetup: (requestId: string, body: object) =>
      api.post(`/api/series/setup-requests/${encodeURIComponent(requestId)}/check`, body),
    getSeriesSetup: (requestId: string) => api.get(`/api/series/setup-requests/${encodeURIComponent(requestId)}`),
    createSeries: (body: unknown) => api.post('/api/series', body),
    updateSeries: (seriesId: string, body: unknown) => api.patch(`/api/series/${seriesId}`, body),
    matchOptions: () => api.get<import('./documentSources').MatchOptions>('/api/payment-reconciliation/v2/match-options'),
    replaceCategoryMappings: (mappings: import('./documentSources').CategoryMapping[]) =>
      api.put<{ mappings: import('./documentSources').CategoryMapping[] }>('/api/payment-reconciliation/v2/category-mappings', { mappings }),
    paidFromSuggestion: (seriesId: string) =>
      api.get<import('./documentSources').PaidFromSuggestion>(`/api/series/${encodeURIComponent(seriesId)}/paid-from-suggestion`),
    uploadSeriesIcon: (seriesId: string, expectedUpdatedAt: string, file: File) =>
      request<import('./documentSources').DocumentSeries>(`/api/series/${encodeURIComponent(seriesId)}/custom-icon?expected_updated_at=${encodeURIComponent(expectedUpdatedAt)}`, {
        method: 'PUT', body: file, headers: { 'Content-Type': file.type || 'application/octet-stream' },
      }),
    createSeriesSchedule: (seriesId: string, body: unknown) =>
      api.post<import('./documentSources').DocumentSeries>(`/api/series/${encodeURIComponent(seriesId)}/schedule`, body),
    updateSeriesSchedule: (seriesId: string, body: unknown) =>
      api.patch<import('./documentSources').DocumentSeries>(`/api/series/${encodeURIComponent(seriesId)}/schedule`, body),
    annualPeriodResetPreview: (seriesId: string) =>
      api.get<{ revision: string; schedule_assignments: number; legacy_assignments: number; dismissed_suggestions: number; period_selections: number; blocked: boolean }>(`/api/series/${encodeURIComponent(seriesId)}/schedule/annual-reset-preview`),
    updateSeriesScheduleGuarded: (seriesId: string, expectedUpdatedAt: string, update: import('./documentSources').DocumentExpectationUpdate, annualResetRevision?: string) =>
      api.patch<import('./documentSources').DocumentSeries>(`/api/series/${encodeURIComponent(seriesId)}/schedule/guarded`, {
        expected_updated_at: expectedUpdatedAt,
        update,
        ...(annualResetRevision ? { annual_reset_revision: annualResetRevision } : {}),
      }),
    seriesScheduleCoverageEligibility: (seriesId: string) =>
      api.get<{ eligible: boolean }>(`/api/series/${encodeURIComponent(seriesId)}/schedule/coverage-eligibility`),
    completeSeriesMigrationReview: (seriesId: string) =>
      api.post<import('./documentSources').DocumentSeries>(`/api/series/${encodeURIComponent(seriesId)}/migration-review`),
    discardMigratedSeries: (seriesId: string) =>
      api.delete(`/api/series/${encodeURIComponent(seriesId)}/migration-review`),
    seriesDeletionPreview: (seriesId: string) =>
      api.get<import('./documentSources').SeriesDeletionPreview>(`/api/series/${encodeURIComponent(seriesId)}/deletion-preview`),
    deleteSeries: (seriesId: string, revision: string) =>
      api.post<void>(`/api/series/${encodeURIComponent(seriesId)}/delete`, { revision }),
    seriesCoveredDateStatus: (seriesId: string, documentIds: number[]) =>
      api.post<import('./documentSources').SeriesCoveredDateStatus>(
        `/api/covered-date-evidence/series/${encodeURIComponent(seriesId)}/status`, { document_ids: documentIds },
      ),
    rescanSeriesCoveredDates: (seriesId: string, documentIds: number[]) =>
      api.post<{ queued_document_ids: number[] }>(
        `/api/covered-date-evidence/series/${encodeURIComponent(seriesId)}/rescan`, { document_ids: documentIds },
      ),
    previewSeriesCorrection: (seriesId: string, body: unknown) => api.post(`/api/series/${seriesId}/correction/preview`, body),
    applySeriesCorrection: (seriesId: string, body: unknown) => api.post(`/api/series/${seriesId}/correction/apply`, body),
    addSeriesMembers: (seriesId: string, documentIds: number[]) =>
      api.post<import('./documentSources').DocumentSeries>(`/api/series/${seriesId}/members`, { document_ids: documentIds }),
    previewTitleReview: (seriesId: string) =>
      api.post<import('./documentSources').SeriesTitleReview>(`/api/series/${encodeURIComponent(seriesId)}/title-review`),
    applyTitleReview: (seriesId: string, body: unknown) =>
      api.post(`/api/series/${encodeURIComponent(seriesId)}/title-apply`, body),
    reopenTitleException: (seriesId: string, documentId: number) =>
      api.delete(`/api/series/${encodeURIComponent(seriesId)}/title-exceptions/${documentId}`),
    externalSignals: (activeOnly = true) =>
      api.get(`/api/external-signals?active_only=${activeOnly}`),
    setExternalSignalRelationship: (signalId: string, body: unknown) =>
      api.put<import('./documentSources').ExternalSignalRelationship>(`/api/external-signals/${encodeURIComponent(signalId)}/relationship`, body),
    acquisitionSources: () => api.get('/api/acquisition-sources'),
    createAcquisitionSource: (body: unknown) => api.post('/api/acquisition-sources', body),
    updateAcquisitionSource: (sourceId: string, body: unknown) =>
      api.patch(`/api/acquisition-sources/${sourceId}`, body),
  },
  coverage: {
    list: (asOf: string, horizonStart?: string) =>
      api.get(`/api/coverage?as_of=${asOf}${horizonStart ? `&horizon_start=${horizonStart}` : ''}`),
    seriesPeriods: (seriesId: string, asOf: string, horizonStart: string, evaluationDate: string) =>
      api.get<import('./documentSources').CoveragePeriodReview[]>(`/api/series/${encodeURIComponent(seriesId)}/coverage-periods?as_of=${encodeURIComponent(asOf)}&horizon_start=${encodeURIComponent(horizonStart)}&evaluation_date=${encodeURIComponent(evaluationDate)}`),
    detail: (occurrenceId: string) => api.get(`/api/coverage/occurrences/${occurrenceId}`),
    nearMatches: (occurrenceId: string) =>
      api.get(`/api/coverage/occurrences/${occurrenceId}/near-matches`),
    confirmPeriod: (occurrenceId: string, documentId: number, primaryDocumentId: number, expectedPrimaryDocumentId: number | null, expectedPeriodDocumentIds: number[], reviewedRecognitions: Record<number, RecognitionReview>, acknowledgedConflicts: Record<number, RecognitionConflict[]>, moveFromPeriodKey?: string) =>
      api.post<import('./documentSources').CoverageOccurrence>(`/api/coverage/occurrences/${encodeURIComponent(occurrenceId)}/confirm-period`, {
        document_id: documentId,
        primary_document_id: primaryDocumentId,
        expected_primary_document_id: expectedPrimaryDocumentId,
        expected_period_document_ids: expectedPeriodDocumentIds,
        reviewed_recognitions: reviewedRecognitions,
        acknowledged_conflicts: acknowledgedConflicts,
        ...(moveFromPeriodKey ? { move_from_period_key: moveFromPeriodKey } : {}),
      }),
    extendGrace: (occurrenceId: string, extendUntil: string) =>
      api.post(`/api/coverage/occurrences/${occurrenceId}/extend-grace`, {
        extend_until: extendUntil,
      }),
    recognition: (occurrenceId: string, documentId: number, documentDate: string | null) =>
      api.get(`/api/coverage/occurrences/${occurrenceId}/recognition/${documentId}${documentDate ? `?document_date=${encodeURIComponent(documentDate)}` : ''}`),
    recognitionWithDocumentDate: (occurrenceId: string, documentId: number) =>
      api.get<RecognitionReview>(`/api/coverage/occurrences/${encodeURIComponent(occurrenceId)}/recognition/${documentId}?use_document_date=true`),
    discardRecognition: (occurrenceId: string) =>
      api.delete(`/api/coverage/occurrences/${occurrenceId}/recognition`),
    reassign: (occurrenceId: string, documentId: number, documentDate: string | null, acknowledgedConflicts: RecognitionConflict[], reviewedRecognition: RecognitionReview, confirmation?: { confirm_by_user: boolean; covered_start: string | null; covered_end: string | null }) =>
      api.post(`/api/coverage/occurrences/${occurrenceId}/reassign`, {
        document_id: documentId,
        document_date: documentDate,
        acknowledged_conflicts: acknowledgedConflicts,
        reviewed_recognition: reviewedRecognition,
        ...confirmation,
      }),
    skip: (occurrenceId: string) =>
      api.post(`/api/coverage/occurrences/${occurrenceId}/skip`),
    restore: (occurrenceId: string) =>
      api.delete(`/api/coverage/occurrences/${occurrenceId}/skip`),
  },
  eob: {
    check: () => api.get('/api/eob/check'),
    classify: (body: unknown) => api.post('/api/eob/classify', body),
    run: (body?: unknown) => api.post('/api/eob/run', body),
    results: (detailed?: boolean) => api.get(`/api/eob/results${detailed ? '?detailed=true' : ''}`),
    runs: () => api.get('/api/eob/runs'),
    matches: (params?: string) => api.get(`/api/eob/matches${params ? `?${params}` : ''}`),
    updateMatch: (id: string, body: unknown) => api.patch(`/api/eob/matches/${id}`, body),
    matchHistory: (id: string) => api.get(`/api/eob/matches/${id}/history`),
    getMatch: (id: string) => api.get(`/api/eob/matches/${id}`),
    confirmMatch: (id: string, body?: unknown) => api.post(`/api/eob/matches/${id}/confirm`, body),
    rejectMatch: (id: string, body?: unknown) => api.post(`/api/eob/matches/${id}/reject`, body),
    manualMatch: (body: unknown) => api.post('/api/eob/matches/manual', body),
    candidates: (docId: string, params?: string) =>
      api.get(`/api/eob/candidates/${docId}${params ? `?${params}` : ''}`),
    matchDetail: (matchId: string) => api.get(`/api/eob/matches/${matchId}/detail`),
    recordDetail: (docId: string) => api.get(`/api/eob/records/${docId}`),
    unmatched: () => api.get('/api/eob/unmatched'),
    bulkUpdate: (body: { ids: string[]; action: 'mark_orphan' | 'mark_paid' }) =>
      api.post('/api/eob/bulk-update', body),
    purgeStale: () => api.post('/api/eob/purge-stale'),
    benchmark: (body?: unknown) => api.post('/api/eob/benchmark', body),
    benchmarkHistory: (params?: string) => api.get(`/api/eob/benchmark/history${params ? `?${params}` : ''}`),
    benchmarkRunDetail: (runId: number) => api.get(`/api/eob/benchmark/history/${runId}`),
    benchmarkTrends: (limit?: number) => api.get(`/api/eob/benchmark/trends${limit ? `?limit=${limit}` : ''}`),
    payMatch: (matchId: string, body: { amount: number; paid_date?: string | null; method?: string | null; notes?: string | null }) =>
      api.post(`/api/eob/matches/${matchId}/pay`, body),
    matchPayments: (matchId: string) => api.get(`/api/eob/matches/${matchId}/payments`),
    paymentSummary: () => api.get('/api/eob/payments/summary'),
    coverage: (groupBy?: string) =>
      api.get(`/api/eob/coverage${groupBy ? `?group_by=${groupBy}` : ''}`),
  },
  actionQueue: {
    check: () => api.get('/api/queue/check'),
    checkMetadataSchema: () => api.get('/api/queue/metadata/schema'),
    setupMetadataSchema: () => api.post('/api/queue/metadata/schema/setup'),
    run: (body?: unknown) => api.post('/api/queue/run', body),
    runStreamUrl: '/api/queue/run/stream',
    status: () => api.get('/api/queue/status'),
    todoDocuments: () => api.get<{ documents: Array<{ id: number; title: string | null; created: string | null; correspondent?: string | null; correspondent_unavailable?: boolean }> }>('/api/queue/todo-documents'),
    clearTodoDocument: (id: number) => api.delete(`/api/queue/todo-documents/${id}`),
    actions: (params?: string) => api.get(`/api/queue/actions${params ? `?${params}` : ''}`),
    action: (id: string) => api.get(`/api/queue/actions/${id}`),
    updateAction: (id: string, body: unknown) => api.patch<DocumentAction>(`/api/queue/actions/${id}`, body),
    actionNotes: (id: string) => api.get(`/api/queue/actions/${id}/notes`),
    createActionNote: (id: string, note: string) =>
      api.post(`/api/queue/actions/${id}/notes`, { note }),
    actionSiblings: (id: string) => api.get(`/api/queue/actions/${id}/siblings`),
    actionLinkCandidates: (id: string, query?: string) =>
      api.get(`/api/queue/actions/${id}/link-candidates${query ? `?q=${encodeURIComponent(query)}` : ''}`),
    linkAction: (id: string, relatedActionId: number) =>
      api.post(`/api/queue/actions/${id}/link`, { related_action_id: relatedActionId }),
    linkDocument: (id: string, relatedDocumentId: number, confirmDistinctPayment = false) =>
      api.post(`/api/queue/actions/${id}/link`, {
        related_document_id: relatedDocumentId,
        ...(confirmDistinctPayment ? { confirm_distinct_payment: true } : {}),
      }),
    replaceSource: (id: string, documentId: number, version: number) =>
      api.post(`/api/queue/actions/${id}/replace-source`, { document_id: documentId, version }),
    unlinkDocument: (id: string, relatedDocumentId: number) =>
      api.delete(`/api/queue/actions/${id}/links/${relatedDocumentId}`),
    splitAction: (id: string, body: unknown) => api.post(`/api/queue/actions/${id}/split`, body),
    mergeActions: (id: string, body: unknown) => api.post(`/api/queue/actions/${id}/merge`, body),
    refreshAction: (id: string) => api.get(`/api/queue/actions/${id}/refresh`),
    bulk: (body: { action: string; action_ids: number[]; snoozed_until?: string; source_removed_document_id?: number }) =>
      api.post<{ affected: number; action: string }>('/api/queue/actions/bulk', body),
    backfill: (body?: unknown) => api.post('/api/queue/actions/backfill', body),
    refreshMetadata: (body?: unknown) => api.post('/api/queue/actions/refresh-metadata', body),
    feedback: (id: string, body: { feedback_type: string; corrected_action_type?: string; reason?: string }) =>
      api.post(`/api/queue/actions/${id}/feedback`, body),
    file: (id: string) => api.post(`/api/queue/actions/${id}/file`),
    sendToReview: (id: string) => api.post(`/api/queue/actions/${id}/review`),
    settings: () => api.get('/api/queue/settings'),
    updateSettings: (body: unknown) => api.put('/api/queue/settings', body),
    paymentCheck: (id: string) =>
      api.get(`/api/payment-reconciliation/v2/actions/${id}`),
    paymentPriority: (actionIds: number[]) =>
      api.post<{ states: Record<string, 'unknown' | 'evidence' | 'no_known_evidence'> }>(
        '/api/payment-reconciliation/v2/priority', { action_ids: actionIds },
      ),
    previewPaymentScan: (actionIds: number[] | null) =>
      api.post<PaymentScanPreview>('/api/payment-reconciliation/v2/force-scans/preview', { action_ids: actionIds }),
    startPaymentScan: (actionIds: number[] | null, previewDigest: string) =>
      api.post<PaymentScanStatus>('/api/payment-reconciliation/v2/force-scans', { action_ids: actionIds, preview_digest: previewDigest }),
    latestPaymentScan: () =>
      api.get<{ run: PaymentScanStatus | null }>('/api/payment-reconciliation/v2/force-scans/latest'),
    paymentScan: (runId: string) =>
      api.get<PaymentScanStatus>(`/api/payment-reconciliation/v2/force-scans/${runId}`),
    previewHistoricalPaymentScan: (scope: HistoricalPaymentScanScope) =>
      api.post<HistoricalPaymentScanPreview>('/api/payment-reconciliation/v2/historical-scans/preview', scope),
    startHistoricalPaymentScan: (scope: HistoricalPaymentScanScope, previewDigest: string) =>
      api.post<HistoricalPaymentScanStatus>('/api/payment-reconciliation/v2/historical-scans', { ...scope, preview_digest: previewDigest }),
    latestHistoricalPaymentScan: () =>
      api.get<{ run: HistoricalPaymentScanStatus | null }>('/api/payment-reconciliation/v2/historical-scans/latest'),
    historicalPaymentScan: (runId: string) =>
      api.get<HistoricalPaymentScanStatus>(`/api/payment-reconciliation/v2/historical-scans/${runId}`),
    historicalPaymentScanReview: (afterId = 0) =>
      api.get<{ documents: Array<{ document_id: number }>; next_after_id: number | null }>(`/api/payment-reconciliation/v2/historical-scans/review?after_id=${afterId}`),
    documentPaymentCheck: (documentId: number) =>
      api.get(`/api/payment-reconciliation/v2/documents/${documentId}`),
    paymentReviewSummary: (documentId: number, signal?: AbortSignal) =>
      api.get<import('./documentActions').PaymentReviewSummary>(`/api/payment-reconciliation/v2/documents/${documentId}/review-summary`, signal),
    searchProposalPayment: (documentId: number, actionId: number) =>
      api.post<{ status: 'queued' | 'checking' }>(`/api/payment-reconciliation/v2/documents/${documentId}/proposals/${actionId}/search`),
    refreshPaymentTag: (id: string) =>
      api.post<{
        payment_tag: import('./documentActions').PaymentTagEvidence;
        related_duplicate_evidence: import('./documentActions').RelatedDuplicateEvidence[];
        related_payment_evidence: import('./documentActions').RelatedPaymentEvidence[];
      }>(`/api/queue/actions/${id}/payment-tag/refresh`),
    dismissPaymentTag: (id: string) =>
      api.post<{ payment_tag: import('./documentActions').PaymentTagEvidence }>(`/api/queue/actions/${id}/payment-tag/dismiss`),
    checkPayment: (id: string, body: {
      revision: string;
      idempotency_key: string;
      search?: {
        mode: 'discovery';
        start_date?: string;
        end_date?: string;
        amount_minor?: number;
        amount_tolerance_minor?: number;
        candidate_limit?: number;
      };
    }) =>
      api.post(`/api/payment-reconciliation/v2/actions/${id}/check-payment`, body),
    checkDocumentPayment: (
      documentId: number,
      body: {
        revision: number;
        idempotency_key: string;
        payee: string;
        amount_minor: number;
        currency: string;
        bill_date: string | null;
        due_date: string | null;
        reference: string | null;
      },
    ) => api.post(`/api/payment-reconciliation/v2/documents/${documentId}/check-payment`, body),
    reviewDocumentPayment: (
      documentId: number,
      body: {
        action: 'confirm' | 'reject';
        transaction_ref: string;
        revision: number;
        idempotency_key: string;
      },
    ) => api.post(`/api/payment-reconciliation/v2/documents/${documentId}/review`, body),
    reviewDocumentPaymentBatch: (
      documentId: number,
      body: {
        action: 'reject_all' | 'undo_reject';
        revision: number;
        idempotency_key: string;
        transaction_refs: string[];
        rejection_key?: string;
      },
    ) => api.post(`/api/payment-reconciliation/v2/documents/${documentId}/review-batch`, body),
    reviewLegacyReceipt: (
      actionId: number,
      documentId: number,
      body: {
        action: 'confirm' | 'reject';
        expected_revision: number;
        idempotency_key: string;
      },
    ) => api.post(
      `/api/payment-reconciliation/v2/actions/${actionId}/receipts/${documentId}/review`,
      body,
    ),
    confirmPayment: (
      id: string,
      body: { revision: string; idempotency_key: string },
    ) =>
      api.post(
        `/api/payment-reconciliation/v2/actions/${id}/confirm-payment`,
        body,
      ),
    reviewPaymentCandidate: (
      id: string,
      body: {
        action: 'confirm' | 'reject' | 'reject_all' | 'undo_reject';
        revision: string;
        idempotency_key: string;
        evidence_id?: string;
        rejection_key?: string;
      },
    ) =>
      api.post(
        `/api/payment-reconciliation/v2/actions/${id}/review-payment-candidate`,
        body,
      ),
    metadataTags: () => api.get('/api/queue/metadata/tags'),
    metadataSavedViews: () => api.get('/api/queue/metadata/saved-views'),
    metadataCorrespondents: (documentId?: number) => api.get(
      `/api/queue/metadata/correspondents${documentId == null ? '' : `?document_id=${documentId}`}`,
    ),
    metadataDocumentTypes: () => api.get('/api/queue/metadata/document-types'),
  },
  intake: {
    quickTriage: (id: number, signal?: AbortSignal) =>
      api.get<import('./quickTriage').QuickTriage>(`/api/intake/documents/${id}/quick-triage`, signal),
    saveQuickTriage: (id: number, data: { answers: import('./quickTriage').QuickTriageAnswer[]; touched_answers?: import('./quickTriage').QuickTriageAnswer[]; note: string; expected_revision: number }) =>
      api.put<import('./quickTriage').QuickTriage>(`/api/intake/documents/${id}/quick-triage`, data),
    quickTriageReviews: (id: number, signal?: AbortSignal) =>
      api.get<Array<{
        status: 'pending' | 'resolved';
        reason: string;
        metadata: {
          decision: string;
          triage_revision: number;
          suggestion_signature?: string;
          suggested_labels?: string[];
          freshness?: 'fresh' | 'stale' | 'unverified';
          outcome?: 'reviewed' | 'set_aside';
        };
      }>>(`/api/intake/documents/${id}/quick-triage/reviews`, signal),
    reviewQuickTriageDecision: (id: number, decision: string, expected_revision: number) =>
      api.put<{ decision: string; revision: number }>(
        `/api/intake/documents/${id}/quick-triage/reviews/${encodeURIComponent(decision)}`,
        { expected_revision },
      ),
    reviewQuickTriageSuggestions: (id: number, expected_signature: string, outcome: 'reviewed' | 'set_aside' = 'reviewed') =>
      api.put<{ decision: string; signature: string }>(
        `/api/intake/documents/${id}/quick-triage/suggestions/review`,
        { expected_signature, outcome },
      ),
    reopenQuickTriageSuggestions: (id: number, expected_signature: string) =>
      api.delete<{ decision: string; signature: string }>(
        `/api/intake/documents/${id}/quick-triage/suggestions/review?expected_signature=${encodeURIComponent(expected_signature)}`,
      ),
    relationshipMetadata: (documentId: number) => api.get<{
      id: number;
      title: string;
      amount?: string | number | null;
      currency?: string | null;
      invoice_number?: string | null;
      document_date?: string | null;
      created?: string | null;
    }>(`/api/intake/documents/${documentId}/relationship-metadata`),
    mobileTriage: (signal?: AbortSignal) =>
      api.get<import('./mobileTriage').MobileTriageResponse>('/api/intake/mobile-triage', signal),
    documents: (params?: {
      pageSize?: number;
      cursor?: string | null;
      search?: string;
      filter?: 'all' | 'actions' | 'missing_type';
      sort?: 'newest' | 'oldest' | 'document_date' | 'title';
    }) => {
      const query = new URLSearchParams();
      if (params?.pageSize != null) query.set('page_size', String(params.pageSize));
      if (params?.cursor) query.set('cursor', params.cursor);
      if (params?.search?.trim()) query.set('search', params.search.trim());
      if (params?.filter && params.filter !== 'all') query.set('queue_filter', params.filter);
      if (params?.sort && params.sort !== 'newest') query.set('sort', params.sort);
      const suffix = query.toString();
      return api.get(`/api/intake/documents${suffix ? `?${suffix}` : ''}`);
    },
    document: (id: string | number) => api.get(`/api/intake/documents/${id}`),
    documentCore: (id: string | number, refreshActionMetadata = false) => api.get(
      `/api/intake/documents/${id}/core${refreshActionMetadata ? '?refresh_action_metadata=true' : ''}`,
    ),
    documentRelationships: (id: string | number, signal?: AbortSignal) =>
      api.get(`/api/intake/documents/${id}/relationships`, signal),
    duplicateSuggestions: (id: string | number, signal?: AbortSignal) =>
      api.get<{
        matches: DuplicateMatch[] | null;
        fetched_at: string | null;
        stale: boolean;
        limited: boolean;
        last_check_failed: boolean;
      }>(`/api/intake/documents/${id}/duplicate-suggestions`, signal),
    relationshipDismissals: (id: string | number, signal?: AbortSignal) =>
      api.get(`/api/intake/documents/${id}/relationship-dismissals`, signal),
    relationshipSearchOptions: (id: string | number, signal?: AbortSignal) =>
      api.get<{
        correspondents: Array<{ id: number; name: string }>;
        document_types: Array<{ id: number; name: string }>;
        series: Array<{ id: string; name: string; correspondent_id: number }>;
      }>(`/api/intake/documents/${id}/relationship-search-options`, signal),
    dismissRelationship: (id: string | number, otherId: number, scope: 'related' | 'payment' = 'related') =>
      api.put(`/api/intake/documents/${id}/relationship-dismissals/${otherId}?scope=${scope}`),
    restoreRelationship: (id: string | number, otherId: number, scope: 'related' | 'related_only' | 'payment' = 'related') =>
      api.delete(`/api/intake/documents/${id}/relationship-dismissals/${otherId}?scope=${scope}`),
    dismissRelationshipBatch: (id: string | number, body: {
      operation_id: string; scope: 'related' | 'payment'; document_ids: number[];
    }) => api.post<{
      operation_id: string; document_id: number; scope: 'related' | 'payment'; added_ids: number[]; undone: boolean;
    }>(`/api/intake/documents/${id}/relationship-dismissal-batches`, body),
    relationshipDismissalBatch: (id: string | number, operationId: string) => api.get<{
      operation_id: string; document_id: number; scope: 'related' | 'payment'; added_ids: number[]; undone: boolean;
    }>(`/api/intake/documents/${id}/relationship-dismissal-batches/${encodeURIComponent(operationId)}`),
    undoRelationshipDismissalBatch: (id: string | number, operationId: string) => api.delete<{
      operation_id: string; document_id: number; scope: 'related' | 'payment'; added_ids: number[]; undone: boolean;
    }>(`/api/intake/documents/${id}/relationship-dismissal-batches/${encodeURIComponent(operationId)}`),
    relationshipCandidates: (id: string | number, query?: string, filters?: {
      correspondent?: string;
      documentType?: string;
      correspondentId?: string;
      documentTypeId?: string;
      seriesId?: string;
      amount?: string;
      createdAfter?: string;
      createdBefore?: string;
    }, options?: { stage?: 'quick' | 'references'; purpose?: 'payment' | 'invoice'; signal?: AbortSignal }) => {
      const params = new URLSearchParams();
      if (query?.trim()) params.set('q', query.trim());
      if (filters) {
        params.set('search', 'true');
        if (filters.correspondent?.trim()) params.set('correspondent', filters.correspondent.trim());
        if (filters.documentType?.trim()) params.set('document_type', filters.documentType.trim());
        if (filters.correspondentId) params.set('correspondent_id', filters.correspondentId);
        if (filters.documentTypeId) params.set('document_type_id', filters.documentTypeId);
        if (filters.seriesId) params.set('series_id', filters.seriesId);
        if (filters.amount?.trim()) params.set('amount', filters.amount.trim());
        if (filters.createdAfter) params.set('created_after', filters.createdAfter);
        if (filters.createdBefore) params.set('created_before', filters.createdBefore);
      }
      if (options?.stage) params.set('stage', options.stage);
      if (options?.purpose) params.set('purpose', options.purpose);
      const suffix = params.toString();
      return api.get(`/api/intake/documents/${id}/relationship-candidates${suffix ? `?${suffix}` : ''}`, options?.signal);
    },
    documentSuggestions: (id: string | number, refresh = false, source: 'both' | 'ml' | 'ai' = 'both', ifStale = false) => {
      const params = new URLSearchParams();
      if (refresh) params.set('refresh', 'true');
      if (source !== 'both') params.set('source', source);
      if (ifStale) params.set('if_stale', 'true');
      const query = params.toString();
      return api.get(`/api/intake/documents/${id}/suggestions${query ? `?${query}` : ''}`);
    },
    changeSuggestionDismissals: (id: string | number, change: { add?: string[]; remove?: string[]; clear?: boolean }) =>
      api.post<{ dismissed_suggestions: string[]; added_suggestions: string[] }>(`/api/intake/documents/${id}/suggestion-dismissals`, change),
    correspondentCommonTags: (correspondentId: string, documentId: number, documentTypeId: string) => {
      const params = new URLSearchParams({ document_id: String(documentId) });
      if (documentTypeId) params.set('document_type_id', documentTypeId);
      return api.get<{ tags: { id: number; same_type_count: number; count: number }[] }>(
        `/api/intake/correspondents/${correspondentId}/common-tags?${params}`,
      );
    },
    savedCheckExtraction: (id: string | number) =>
      api.get<{ result: CheckExtractionResult | null; stale: boolean }>(`/api/intake/documents/${id}/check-extraction`),
    extractCheck: (
      id: string | number, expectedModified: string,
      onProgress?: (progress: CheckExtractionProgress) => void, signal?: AbortSignal,
      persistResult = false,
    ) =>
      streamCheckExtraction(
        `/api/intake/documents/${id}/extract-check/stream`,
        { expected_modified: expectedModified, send_to_ai: true, persist_result: persistResult },
        onProgress, signal,
      ),
    documentActions: (id: string | number) => api.get(`/api/intake/documents/${id}/actions`),
    documentOcr: (id: string | number) => api.get(`/api/intake/documents/${id}/ocr`),
    saveDocument: (id: string | number, body: unknown) =>
      api.put(`/api/intake/documents/${id}`, body),
    refresh: (id: string | number, expectedModified: string, refreshSuggestions = true) =>
      api.post(
        `/api/intake/documents/${id}/refresh?expected_modified=${encodeURIComponent(expectedModified)}${refreshSuggestions ? '' : '&refresh_suggestions=false'}`,
      ),
    createTaxonomy: (
      kind: 'tag' | 'correspondent' | 'document_type' | 'storage_path',
      name: string,
    ) => api.post(`/api/intake/taxonomies/${kind}`, { name }),
    createAction: (documentId: string | number, body: unknown) =>
      api.post(`/api/intake/documents/${documentId}/actions`, body),
    deleteAction: (actionId: string | number) =>
      api.delete(`/api/intake/actions/${actionId}`),
  },
  alerts: {
    list: (params?: string) => api.get(`/api/insights/alerts${params ? `?${params}` : ''}`),
    summary: () => api.get('/api/insights/alerts/summary'),
    acknowledge: (id: string) => api.patch(`/api/insights/alerts/${id}/acknowledge`, undefined),
    resolve: (id: string) => api.patch(`/api/insights/alerts/${id}/resolve`, undefined),
    cleanup: () => api.post('/api/insights/alerts/cleanup'),
  },
  insights: {
    list: (params?: string) => api.get(`/api/insights${params ? `?${params}` : ''}`),
    get: (id: string) => api.get(`/api/insights/${id}`),
    acknowledge: (id: string) => api.post(`/api/insights/${id}/acknowledge`),
    archive: (id: string) => api.post(`/api/insights/${id}/archive`),
    bulk: (body: { action: 'acknowledge' | 'archive'; ids: string[] }) =>
      api.post('/api/insights/bulk', body),
    summary: () => api.get('/api/insights/summary'),
    history: (seriesId: string) => api.get(`/api/insights/history/${seriesId}`),
  },
  admin: {
    weights: {
      get: () => api.get('/api/admin/weights'),
      update: (body: unknown) => api.put('/api/admin/weights', body),
    },
    schedules: {
      get: () => api.get('/api/admin/schedules'),
      update: (body: unknown) => api.put('/api/admin/schedules', body),
    },
    retention: {
      get: () => api.get('/api/admin/retention'),
      update: (body: unknown) => api.put('/api/admin/retention', body),
    },
    cleanup: (body: unknown) => api.post('/api/admin/cleanup', body),
    storage: () => api.get('/api/admin/storage'),
    documentTypes: () => api.get('/api/admin/document-types'),
    documentTypeMapping: {
      get: () => api.get('/api/admin/document-type-mapping'),
      update: (body: unknown) => api.put('/api/admin/document-type-mapping', body),
    },
  },
  rules: {
    list: () => api.get('/api/rules'),
    get: (id: string) => api.get(`/api/rules/${id}`),
    create: (body: unknown) => api.post('/api/rules', body),
    update: (id: string, body: unknown) => api.put(`/api/rules/${id}`, body),
    delete: (id: string) => api.delete(`/api/rules/${id}`),
    toggle: (id: string, body: { enabled: boolean }) => api.patch(`/api/rules/${id}/toggle`, body),
    test: (id: string, body: unknown) => api.post(`/api/rules/${id}/test`, body),
  },
  documents: {
    metadata: (id: string | number) => api.get<PaperlessDocumentMetadata>(`/api/documents/${id}/metadata`),
    preview: (id: string | number) => `/api/documents/${id}/metadata`,
    download: (id: string | number) => `/api/documents/${id}/download`,
    thumbnailUrl: (id: string | number) => `/api/statements/documents/${id}/thumb`,
    previewUrl: (id: string | number) => `/api/statements/documents/${id}/preview`,
    downloadUrl: (id: string | number) => `/api/documents/${id}/download`,
    deletionImpact: (id: number) => api.get<DocumentDeletionImpact>(`/api/documents/${id}/deletion-impact`),
    /** Moves the document to the Paperless trash and cleans up OWL. */
    delete: async (id: number, origin: 'comparison_left' | 'comparison_right' | 'document_workspace' = 'document_workspace') => {
      const result = await api.delete<{ document_id: number; deletion_event_id: string; status: string }>(`/api/documents/${id}?origin=${origin}`);
      if (result.status === 'completed' && result.deletion_event_id) {
        window.dispatchEvent(new CustomEvent('owl-document-deleted', { detail: result }));
      }
      return result;
    },
    restoreDeletion: async (eventId: string) => {
      const result = await api.post<{ document_id: number }>(`/api/documents/deletion-history/${encodeURIComponent(eventId)}/restore`);
      window.dispatchEvent(new CustomEvent('owl-document-restored', { detail: { ...result, deletion_event_id: eventId } }));
      return result;
    },
    /** Cleans up OWL only, for a document Paperless no longer has. */
    cleanUpDeleted: (id: number) => api.post(`/api/documents/${id}/deleted-cleanup`),
    monarchDelivery: {
      status: (id: string | number) =>
        api.get<MonarchDeliveryResult>(`/api/documents/${id}/monarch-delivery`),
      send: (id: string | number) =>
        api.post<MonarchDeliveryResult>(`/api/documents/${id}/monarch-delivery`, {
          confirmed: true,
        }),
      reconcile: (id: string | number) =>
        api.post<MonarchDeliveryResult>(
          `/api/documents/${id}/monarch-delivery/reconcile`,
        ),
      retry: (id: string | number) =>
        api.post<MonarchDeliveryResult>(
          `/api/documents/${id}/monarch-delivery/retry`,
          { confirmed: true },
        ),
    },
  },
  triage: {
    queue: (params?: string) => api.get(`/api/triage/queue${params ? `?${params}` : ''}`),
    reviewQueue: (params?: string) => api.get(`/api/triage/review-queue${params ? `?${params}` : ''}`),
    item: (id: string) => api.get(`/api/triage/queue/${id}`),
    resolve: (id: string, body: { action: string; payload?: unknown }) =>
      api.post(`/api/triage/queue/${id}/resolve`, body),
    defer: (id: string, body?: { until?: string }) =>
      api.post(`/api/triage/queue/${id}/defer`, body),
    dismiss: (id: string) => api.post(`/api/triage/queue/${id}/dismiss`),
    undo: (id: string) => api.post(`/api/triage/queue/${id}/undo`),
    bulk: (body: { action: string; item_ids: string[]; payload?: unknown }) =>
      api.post<{ affected: number }>('/api/triage/queue/bulk', body),
    bulkConfirmThreshold: (body: { min_confidence: number }) =>
      api.post<{ affected: number }>('/api/triage/queue/bulk-confirm-threshold', body),
    stats: () => api.get('/api/triage/stats'),
    populate: () => api.post('/api/triage/queue/populate'),
    scanNaming: () => api.post<{ items_created: number; incomplete_groups: number }>('/api/triage/queue/naming-scan'),
    orphans: {
      findMatch: (id: string) => api.post(`/api/triage/orphans/${id}/find-match`),
      defer: (id: string) => api.post(`/api/triage/orphans/${id}/defer`),
      selfPay: (id: string) => api.post(`/api/triage/orphans/${id}/self-pay`),
      alreadyPaid: (id: string) => api.post(`/api/triage/orphans/${id}/already-paid`),
      notMedical: (id: string) => api.post(`/api/triage/orphans/${id}/not-medical`),
    },
    paperlessSync: () => api.post('/api/triage/paperless-sync'),
  },
  duplicates: {
    link: (first: number, second: number) =>
      api.get<DocumentLink>(`/api/duplicates/link?first_id=${first}&second_id=${second}`),
    setLink: (body: { first_id: number; second_id: number; link_type: LinkType; source_document_id?: number }) =>
      api.put<DocumentLink>('/api/duplicates/link', body),
    comparisonSettings: () => api.get<{ auto_analyze: boolean }>('/api/duplicates/comparison/settings'),
    saveComparisonSettings: (auto_analyze: boolean) => api.put<{ auto_analyze: boolean }>('/api/duplicates/comparison/settings', { auto_analyze }),
    compareChecksums: (first: number, second: number) => api.get<{ status: 'same' | 'different' | 'unavailable' }>(`/api/duplicates/comparison/checksum?first_id=${first}&second_id=${second}`),
    compareOcr: (first: number, second: number) => api.get<{ status: 'same' | 'different' | 'insufficient' }>(`/api/duplicates/comparison/ocr?first_id=${first}&second_id=${second}`),
    comparisonPageCount: (id: number) => api.get<{ page_count: number }>(`/api/duplicates/comparison/documents/${id}/page-count`),
    savedComparison: (first: number, second: number) =>
      api.get<{ analysis: ComparisonAnalysis | null }>(`/api/duplicates/comparison/analysis?first_id=${first}&second_id=${second}`),
    analyzeComparison: (first_id: number, second_id: number, signal: AbortSignal, force = false) =>
      api.post<ComparisonAnalysis>('/api/duplicates/comparison/analyze', { first_id, second_id, force }, signal),
    saveComparisonValues: (body: {
      first_id: number;
      second_id: number;
      changes: { document_id: number; field_name: ComparisonSaveField; replace: boolean; value?: string }[];
      expected_modified: Record<number, string>;
    }) =>
      api.post<{ results: { document_id: number; field_name: ComparisonSaveField; status: string; message?: string }[] }>(
        '/api/duplicates/comparison/save', body,
      ),
    list: (params?: string) => api.get(`/api/duplicates${params ? `?${params}` : ''}`),
    get: (id: string) => api.get(`/api/duplicates/${id}`),
    resolve: (id: string, body: { resolution: string; primary_doc_id?: number; relationship_type?: string }) =>
      api.post(`/api/duplicates/${id}/resolve`, body),
    scan: () => api.post('/api/duplicates/scan'),
    previewRelationshipScan: (body?: unknown) => api.post('/api/duplicates/scan/preview', body),
    startRelationshipScan: (body?: unknown) => api.post('/api/duplicates/scan/runs', body),
    relationshipScanStatus: (runId: string) => api.get(`/api/duplicates/scan/runs/${runId}`),
    settings: () => api.get<{ auto_detect_enabled: boolean }>('/api/duplicates/settings'),
    updateSettings: (body: { auto_detect_enabled: boolean }) =>
      api.put<{ auto_detect_enabled: boolean }>('/api/duplicates/settings', body),
    checkSingle: (body: { document_id: number }) =>
      api.post<{
        document_id: number;
        matches: DuplicateMatch[];
      }>('/api/duplicates/check-single', body),
  },
  relationships: {
    list: (documentId: number, direction = 'all') =>
      api.get(`/api/relationships/documents/${documentId}?direction=${direction}`),
    graph: (actionId: number) => api.get(`/api/relationships/graph?action_id=${actionId}`),
    propose: (body: unknown) => api.post('/api/relationships/propose', body),
    create: (body: unknown) => api.post('/api/relationships', body),
    createPaymentEvidence: (body: {
      left_document_id: number; right_document_id: number; existing_relationship_only?: boolean;
      payment_document_id?: number; evidence_status?: 'posted' | 'pending' | 'scheduled';
      action_id?: number; confirm_distinct_payment?: boolean;
    }) =>
      api.post('/api/relationships/payment-evidence', body),
    paymentLinks: (documentId: number, signal?: AbortSignal) =>
      api.get<{
        document_id: number;
        count: number;
        pay_actions: Array<{ id: number; title: string; status: string; amount: number | null; currency: string | null; due_date: string | null }>;
        links: Array<{
          relationship_id: string; payment_document_id: number; invoice_document_id: number;
          evidence_status: 'posted' | 'pending' | 'scheduled'; needs_review: boolean;
          counted: boolean; counted_action_ids: number[];
          pay_actions: Array<{ id: number; title: string; status: string; amount: number | null; currency: string | null; due_date: string | null }>;
        }>;
      }>(`/api/relationships/payment-links/${documentId}`, signal),
    confirmPaymentEvidence: (id: string) =>
      api.post(`/api/relationships/${id}/confirm-payment-evidence`),
    remove: (id: string) => api.delete(`/api/relationships/${id}`),
    retryProjection: (id: string) => api.post(`/api/relationships/${encodeURIComponent(id)}/retry-projection`),
    projectionHealth: () => api.get('/api/relationships/projection-health'),
    reconcileProjections: () => api.post('/api/relationships/reconcile-projections'),
    projectionSyncRuns: () => api.get('/api/relationships/projection-sync-runs'),
  },
  metadata: {
    get: (docId: string | number) => api.get(`/api/metadata/${docId}?context=account_review`),
    correct: (docId: string | number, body: { field_name: string; corrected_value: string; original_value?: string; confidence?: number; source_region?: unknown; notes?: string; identifier_class?: string; expected_modified?: string; initiated_by?: string }) =>
      api.post(`/api/metadata/${docId}/correct`, body),
    confirm: (docId: string | number, body: { field_name: string; current_value?: string; confidence?: number; source_region?: unknown }) =>
      api.post(`/api/metadata/${docId}/confirm`, body),
    writeback: (docId: string | number, body: unknown) =>
      api.post(`/api/metadata/${docId}/writeback`, body),
    corrections: (params?: string) => api.get(`/api/metadata/corrections${params ? `?${params}` : ''}`),
  },
  dashboard: {
    get: () => api.get('/api/triage/dashboard'),
    corrections: (params?: string) => api.get(`/api/triage/corrections${params ? `?${params}` : ''}`),
    undoCorrection: (eventId: string) => api.post(`/api/triage/corrections/${eventId}/undo`),
    notificationConfig: () => api.get('/api/triage/notifications/config'),
    updateNotificationConfig: (body: { channel: string; enabled: boolean; config?: unknown }) =>
      api.put('/api/triage/notifications/config', body),
  },
  extraction: {
    patterns: () => api.get('/api/extraction/account-numbers/patterns'),
    extractText: (body: { text: string }) => api.post('/api/extraction/account-numbers/extract-text', body),
    extractDocument: (body: { document_id: number; write_to_paperless?: boolean }) =>
      api.post('/api/extraction/account-numbers/extract', body),
    backfill: (body: { document_ids?: number[]; write_to_paperless?: boolean; limit?: number }) =>
      api.post('/api/extraction/account-numbers/backfill', body),
  },
  ocrQuality: {
    indicators: (documentIds: number[]) =>
      api.post<{ assessments: import('../hooks/useOcrSummary').OcrDocumentIndicator[] }>(
        '/api/ocr-quality/indicators', { document_ids: documentIds },
      ),
    distribution: () => api.get('/api/ocr-quality/distribution'),
    calibrationSummary: () => api.get('/api/ocr-quality/calibration/summary'),
    documents: (params?: string) => api.get(`/api/ocr-quality/documents${params ? `?${params}` : ''}`),
    documentDetail: (documentId: number | string) => api.get(`/api/ocr-quality/documents/${documentId}`),
    assessDocument: (documentId: number | string) => api.post(`/api/ocr-quality/documents/${documentId}/assess`),
    forceStage2: (documentId: number | string) => api.post(`/api/ocr-quality/documents/${documentId}/stage2`),
    downstreamOutcomes: () => api.get('/api/ocr-quality/downstream-outcomes'),
    runs: (limit?: number) => api.get(`/api/ocr-quality/runs${limit ? `?limit=${limit}` : ''}`),
    run: (runId: string) => api.get(`/api/ocr-quality/runs/${runId}`),
    runReport: (runId: string) => api.get(`/api/ocr-quality/runs/${runId}/report`),
    startRun: (body?: { batch_size?: number; tags?: string[]; correspondent?: string }) =>
      api.post('/api/ocr-quality/runs', body ?? {}),
    rollback: (documentId: number | string, body: { target_candidate_id?: string; actor: string }) =>
      api.post(`/api/ocr-quality/documents/${documentId}/rollback`, body),
    resumeRun: (runId: string, body?: { batch_size?: number; tags?: string[]; correspondent?: string }) =>
      api.post(`/api/ocr-quality/runs/${runId}/resume`, body ?? {}),
    sampleRun: (
      runId: string,
      body?: { sample_size?: number; seed?: string; min_per_stratum?: number; max_pages?: number },
    ) => api.post(`/api/ocr-quality/runs/${runId}/sample`, body ?? {}),
    candidates: {
      request: (body: { document_ids: number[]; engines?: string[]; settings?: unknown; actor?: string }) =>
        api.post<{ candidate_ids: string[]; count: number }>('/api/ocr-quality/candidates', body),
      list: (params?: { document_id?: number; state?: string }) => {
        const qs = new URLSearchParams();
        if (params?.document_id != null) qs.set('document_id', String(params.document_id));
        if (params?.state) qs.set('state', params.state);
        const query = qs.toString();
        return api.get(`/api/ocr-quality/candidates${query ? `?${query}` : ''}`);
      },
      get: (candidateId: string) => api.get(`/api/ocr-quality/candidates/${candidateId}`),
      text: (candidateId: string) => api.get(`/api/ocr-quality/candidates/${candidateId}/text`),
      decide: (candidateId: string, body: { decision: 'accepted' | 'rejected'; reason?: string; actor: string }) =>
        api.post(`/api/ocr-quality/candidates/${candidateId}/decision`, body),
      cancel: (candidateId: string) => api.post(`/api/ocr-quality/candidates/${candidateId}/cancel`),
      retryInvalidation: (candidateId: string, body: { actor: string }) =>
        api.post(`/api/ocr-quality/candidates/${candidateId}/retry-invalidation`, body),
      // Region-level inspection for a candidate's own stored PDF (issue
      // #134 x #18 — connects region inspection to candidate comparison).
      regions: (candidateId: string, page = 1) =>
        api.get(`/api/ocr-quality/candidates/${candidateId}/regions?page=${page}`),
      pageImageUrl: (candidateId: string, page: number, dpi?: number) =>
        `/api/ocr-quality/candidates/${candidateId}/pages/${page}/image${dpi ? `?dpi=${dpi}` : ''}`,
    },
    // Region-level inspection (issue #134, Part 1 — read-only, on-demand).
    regions: (documentId: number | string, page = 1) =>
      api.get(`/api/ocr-quality/documents/${documentId}/regions?page=${page}`),
    pageImageUrl: (documentId: number | string, page: number, dpi?: number) =>
      `/api/ocr-quality/documents/${documentId}/pages/${page}/image${dpi ? `?dpi=${dpi}` : ''}`,
    // Box-level diffing between two word-box lists for the same page
    // (connects region inspection with candidate comparison).
    regionsDiff: (body: {
      words_a: { text: string; x0: number; top: number; x1: number; bottom: number }[];
      words_b: { text: string; x0: number; top: number; x1: number; bottom: number }[];
      page_width: number;
      page_height: number;
    }) => api.post('/api/ocr-quality/regions/diff', body),
    // Manual annotations (issue #134, Part 2 — the only mutation endpoints here).
    annotations: {
      list: (documentId: number | string, page?: number) =>
        api.get(`/api/ocr-quality/documents/${documentId}/annotations${page ? `?page=${page}` : ''}`),
      create: (
        documentId: number | string,
        body: {
          page?: number;
          x0: number;
          top: number;
          x1: number;
          bottom: number;
          label: string;
          note?: string | null;
          created_by?: string | null;
        },
      ) => api.post(`/api/ocr-quality/documents/${documentId}/annotations`, body),
      update: (
        documentId: number | string,
        annotationId: number | string,
        body: Partial<{
          page: number;
          x0: number;
          top: number;
          x1: number;
          bottom: number;
          label: string;
          note: string | null;
        }>,
      ) => api.patch(`/api/ocr-quality/documents/${documentId}/annotations/${annotationId}`, body),
      remove: (documentId: number | string, annotationId: number | string) =>
        api.delete(`/api/ocr-quality/documents/${documentId}/annotations/${annotationId}`),
    },
  },
};
