import { parseApiDate } from './dateTime';
export type SourceDisposition =
  | 'expectations_configured'
  | 'no_series_expected'
  | 'historical_only'
  | 'waiting_for_history'
  | 'ignored_retired';
export type ReopenReason =
  | 'new_source'
  | 'new_document'
  | 'repeatable_pattern_detected'
  | 'external_relationship_proposed'
  | 'series_membership_changed'
  | 'metadata_changed'
  | 'correspondent_orphaned'
  | 'correspondent_relinked'
  | 'waiting_revisit_due'
  | 'manual';
export type DocumentKind =
  | 'statement'
  | 'invoice'
  | 'bill'
  | 'receipt'
  | 'paycheck'
  | 'tax_document'
  | 'renewal'
  | 'record'
  | 'other';
export type ExpectationMode = 'recurring' | 'periodic' | 'one_off' | 'irregular' | 'not_expected';
export type CadenceFrequency = 'monthly' | 'semi_monthly' | 'biweekly' | 'quarterly' | 'semi_annual' | 'annual';
export type CoverageState =
  | 'upcoming'
  | 'due_soon'
  | 'missing'
  | 'unverified'
  | 'fulfilled'
  | 'fulfilled_late'
  | 'skipped'
  | 'unmonitored'
  | 'cancelled';

export interface DocumentSource {
  correspondent_id: number;
  current_name: string;
  review_state: 'needs_review' | 'resolved';
  disposition: SourceDisposition | null;
  lifecycle: 'active' | 'orphaned' | 'retired';
  reopen_reasons: ReopenReason[];
  waiting_revisit_date?: string | null;
  aliases: string[];
  category?: string | null;
  category_tag_id?: number | null;
  website_url?: string | null;
  icon?: string | null;
  waiting_monitoring_enabled?: boolean;
  notes?: string | null;
  last_evidence_at?: string | null;
  last_reviewed_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaperlessCorrespondentSettings {
  name: string;
  match: string;
  matching_algorithm: number;
  is_insensitive: boolean;
  revision: string;
  writes_enabled: boolean;
}

export const matchingAlgorithms = ['Disabled', 'Any word', 'All words', 'Exact', 'Regular expression', 'Fuzzy', 'Automatic'];

export interface CategoryMapping {
  source_kind: 'tag' | 'document_type';
  source_id: number;
  category_id: string;
  category_name: string;
}

export interface MatchOptions {
  payees: { payee_ref: string; name: string }[];
  categories: { id: string; name: string; group: string }[];
  categories_error: string | null;
  tags: { id: number; name: string }[];
  document_types: { id: number; name: string }[];
  paperless_error: string | null;
  mappings: CategoryMapping[];
}

export interface DocumentSeries {
  id: string;
  source_correspondent_id: number;
  name: string;
  kind: DocumentKind;
  discriminator?: string | null;
  icon?: string | null;
  paid_from_account_id?: string | null;
  expected_payment_mode?: 'autopay' | 'manual' | 'not_applicable' | null;
  tyrion_payee_ref?: string | null;
  tyrion_payee_name?: string | null;
  monarch_category_id?: string | null;
  monarch_category_name?: string | null;
  schedule?: SeriesSchedule | null;
  schedule_updated_at?: string | null;
  schedule_review_required?: boolean;
  migration_review_required?: boolean;
  document_ids: number[];
  overlapping_document_ids?: number[];
  membership_revision: number;
  created_at: string;
  updated_at: string;
  title_addition?: { renamed: number; review_needed: number; message: string } | null;
}

export interface SeriesDocumentAssignment {
  document_id: number;
  is_member: boolean;
  legacy_period: { period_key: string; document_date: string | null } | null;
  confirmed: SeriesPeriodMatch[];
  candidates: SeriesPeriodMatch[];
  pending: { occurrence_id: string; period_key: string; document_date: string | null; schedule_status: DocumentExpectation['status'] }[];
  dismissed_period_suggestions?: string[];
}

export interface SeriesDocumentBrowserQuery {
  query: string;
  sort: 'newest' | 'oldest' | 'title' | 'id';
  pageSize: number;
  pageNumber: number;
  periodFilter: string;
  titleFilter: string;
  availabilityFilter: string;
  layout?: 'list' | 'grid';
}

export const DEFAULT_SERIES_DOCUMENT_QUERY: SeriesDocumentBrowserQuery = {
  query: '', sort: 'newest', pageSize: 25, pageNumber: 1,
  periodFilter: 'all', titleFilter: 'all', availabilityFilter: 'all', layout: 'list',
};

export function seriesDocumentAssignmentState(assignment?: SeriesDocumentAssignment, reviewUnassigned = false) {
  if (!assignment?.is_member) return 'unknown';
  if (assignment.pending.length || assignment.candidates.length
    || assignment.confirmed.some((item) => item.review_required)
    || !assignment.confirmed.length && (assignment.legacy_period || reviewUnassigned)) return 'review';
  return assignment.confirmed.length ? 'confirmed' : 'unassigned';
}

export function matchesSeriesDocumentAssignmentFilter(assignment: SeriesDocumentAssignment | undefined, filter: string, reviewUnassigned: boolean) {
  if (filter === 'all') return true;
  if (filter === 'no_current') return Boolean(assignment?.is_member && !assignment.pending.length
    && !assignment.candidates.length && !assignment.legacy_period
    && assignment.confirmed.every((item) => item.schedule_status !== 'confirmed'));
  return seriesDocumentAssignmentState(assignment, reviewUnassigned) === filter;
}

export interface SeriesAssignmentHistory {
  series_id: string;
  assignments: SeriesDocumentAssignment[];
}

export interface SeriesPeriodMatch {
  occurrence_id: string | null;
  period_key: string;
  document_date: string | null;
  schedule_status: DocumentExpectation['status'];
  is_primary: boolean;
  provenance: string | null;
  review_required: boolean;
}

export interface SeriesSuggestion {
  series_id: string;
  reasons: string[];
  fingerprint: string;
  possible_overlap?: boolean;
  evidence_document: { id: number; title: string; created: string };
}

export interface SeriesSuggestions {
  candidates: SeriesSuggestion[];
  limited: boolean;
  decision_fingerprint?: string;
  not_series?: boolean;
  current_member?: boolean;
}

export interface WebsiteLookup {
  id: string;
  website_url: string;
  status: 'pending' | 'ready' | 'failed';
  site_title: string | null;
  category: string | null;
  has_icon: boolean;
  warning: string | null;
  error: string | null;
  updated_at: string;
}

export interface PayeeSuggestion {
  id: string;
  display_hint: string;
  classification: string;
  basis: 'linked_account' | 'name_only';
  source_as_of: string;
  reviewed_at: string | null;
  document_decision: 'unknown' | 'documents_expected' | 'no_documents_expected';
}

export interface SeriesAnalysisSuggestion {
  suggestion_key: string;
  kind: DocumentKind;
  series_discriminator: string;
  statement_series_id?: string | null;
  expectation_mode: ExpectationMode | 'unknown';
  document_ids: number[];
  sample_document_ids: number[];
  evidence: {
    confidence?: number | null;
    reason_codes: string[];
    sample_size: number;
  };
}

export interface SeriesAnalysisResult {
  correspondent_id: number;
  correspondent_name: string;
  analyzed_at: string;
  observed_summary: {
    document_count: number;
    candidate_series_count: number;
    excluded_document_count?: number;
  };
  signal_id?: string | null;
  signal_label?: string | null;
  low_evidence_document_count: number;
  documents: SourceDocument[];
  suggestions: SeriesAnalysisSuggestion[];
}

export interface SourceDocument {
  id: number;
  title: string;
  created: string;
  correspondent_id?: number | null;
  document_type?: string | null;
  tags: string[];
  account_identifier_display?: string | null;
  account_identifier_source?: 'stored' | 'extracted' | 'extraction_failed' | null;
  document_amount?: string | null;
  document_currency?: string | null;
}

export interface SeriesBrowseDocument {
  id: number;
  title?: string;
  created?: string;
  correspondent?: number | null;
  document_type?: number | string | null;
  tags?: Array<number | string>;
  series_member_unavailable?: true;
  account_identifier_display?: string | null;
  account_identifier_source?: SourceDocument['account_identifier_source'];
  document_amount?: string | null;
  document_currency?: string | null;
  display_fields?: Array<{ label: string; value: string | number | boolean }>;
}

export interface SeriesBrowsePage {
  results: SeriesBrowseDocument[];
  count: number;
  next_page: number | null;
  series_metadata_unavailable?: boolean;
  series_metadata_error?: { code: string; message: string; retryable: boolean };
  series_membership: {
    total: number;
    matching: number;
    unavailable: number | null;
    revision: number;
  };
}

export const CALENDAR_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

export interface CorrespondentActivity {
  action: ActivityAction | null;
  completed_action: ActivityAction | null;
  possible_payment: ActivityPayment | null;
  recorded_payment: ActivityPayment | null;
  paid_tag: { document_id: number; observed_at: string | null; refresh_failed: boolean } | null;
  pending_actions?: (ActivityAction & { urgency: string | null; due_date: string | null })[];
  payment_reviews?: { action_id: number | null; document_id: number; candidate_count: number }[];
  bills?: ActivityBill[];
}

export interface ActivityBill {
  action_id: number;
  document_id: number;
  title: string;
  status: 'pending' | 'acknowledged' | 'completed';
  due_date: string | null;
  amount: number | null;
  currency: string | null;
  completed_at: string | null;
  receipt_document_ids: number[];
}

export interface CorrespondentDesk {
  standalone_document_ids: number[];
  /** Keyed by document ID. A document that is absent has never been analyzed. */
  amount_states: Record<string, 'suggested' | 'none'>;
}

interface ActivityAction {
  action_id: number;
  document_id: number;
  title: string;
  action_type: string;
  status: string;
  observed_at: string | null;
}

interface ActivityPayment {
  action_id: number | null;
  document_id: number;
  status: string | null;
  transaction_date: string | null;
  observed_at: string | null;
  source: 'action_payment_check' | 'document_payment_check';
}

export interface DocumentExpectation {
  id: string;
  source_correspondent_id: number;
  series_id?: string | null;
  name: string;
  kind: DocumentKind;
  expectation_mode: ExpectationMode;
  status: 'suggested' | 'confirmed' | 'dismissed' | 'retired';
  schedule_review_required?: boolean;
  covered_period_convention?: 'start_date' | 'end_date' | 'ask_me' | null;
  updated_at?: string;
  cadence?: {
    frequency: CadenceFrequency;
    annual_period_timing?: 'after' | 'start';
    expected_day?: number | null;
    expected_days?: [number, number] | null;
    availability_delay_days: number;
    grace_period_days: number;
    anchor?: { version: 1; month: number } | null;
    start_date?: string | null;
    end_date?: string | null;
  } | null;
  calendar_rule?: {
    rule_type: string;
    expected_month?: number | null;
    expected_quarter?: number | null;
    tax_year_offset?: number | null;
    occurrence_id?: string | null;
    due_start?: string | null;
    due_end?: string | null;
    occurrence_status?: string | null;
  } | null;
  importance: 'routine' | 'important' | 'critical';
  monitoring_mode: 'none' | 'presence' | 'deadline';
  grace_period_days: number;
  fulfillment_rule?: {
    match_series: boolean;
    match_kind: boolean;
    match_calendar_period: boolean;
    required_tag_ids: number[];
    required_document_type_id?: number | null;
  };
  title_convention?: {
    template: string;
    date_basis: string;
    example?: string | null;
    tag_bindings?: { name: string; parent: string; mode: 'leaf' | 'full_path'; multiple?: 'ask' | 'join'; separator?: string }[];
    custom_field_bindings?: { name: string; field_id: number }[];
    subject_binding?: { tag_ids: number[]; multiple?: 'ask' | 'join'; separator?: string } | null;
    on_add?: 'review' | 'automatic';
    queue_enabled?: boolean;
  } | null;
  acquisition?: SeriesAcquisition | null;
  acquisition_source_id?: string | null;
  acquisition_notes?: string | null;
  evidence: {
    source: string;
    reason_codes: string[];
    confidence?: number | null;
    sample_size: number;
    observed_from?: string | null;
    observed_to?: string | null;
  };
}

export type SeriesSchedule = Omit<DocumentExpectation,
  'id' | 'series_id' | 'source_correspondent_id' | 'name' | 'kind' | 'updated_at' | 'schedule_review_required'>;

export type DocumentExpectationUpdate = Partial<SeriesSchedule>;

export interface SeriesTitleFinding {
  preview_id: string;
  operation: { document_id: number; expected: { title: string } };
  proposed: { title: string };
  violations: string[];
  unresolved_violations: string[];
  missing_title_fields: string[];
  title_resolution?: import('./namingRules').TitleResolution | null;
}

export interface SeriesTitleReview {
  matched_document_count: number;
  findings: SeriesTitleFinding[];
  accepted_exceptions: SeriesTitleFinding[];
  expectation_updated_at: string;
  membership_revision: number;
  writes_enabled: boolean;
}

export interface SeriesDeletionImpact {
  members: number;
  occurrences: number;
  recognition_pending: number;
  recognition_events: number;
  matches: number;
  match_documents: number;
  match_events: number;
  signal_links: number;
  aliases: number;
  [key: string]: number;
}

export interface SeriesDeletionPreview {
  series_id: string;
  member_document_ids: number[];
  impact: SeriesDeletionImpact;
  revision: string;
}

export interface SeriesCoveredDateStatusItem {
  document_id: number;
  state: 'pending' | 'complete' | 'failed';
  last_error: string | null;
  background_retry: Record<string, unknown> | null;
}

export interface SeriesCoveredDateStatus {
  items: SeriesCoveredDateStatusItem[];
}

export function seriesScheduleViews(series: DocumentSeries[]): DocumentExpectation[] {
  return series.flatMap((item) => item.schedule ? [{
    ...item.schedule,
    id: item.id,
    series_id: item.id,
    source_correspondent_id: item.source_correspondent_id,
    name: item.name,
    kind: item.kind,
    updated_at: item.schedule_updated_at ?? undefined,
    schedule_review_required: item.schedule_review_required,
  }] : []);
}

export interface ExternalSignalRelationship {
  signal_id: string;
  source_correspondent_id?: number | null;
  series_ids: string[];
  resolution: 'unresolved' | 'linked' | 'not_expected' | 'deferred';
  safe_label?: string | null;
  revisit_date?: string | null;
  updated_at: string;
}

export interface PaidFromSuggestion {
  accounts: {
    account_id: string | null;
    account_display_name: string;
    account_last_four: string | null;
    transactions: { transaction_date: string | null; document_ids: number[] }[];
  }[];
  unidentified_count: number;
}

export interface ExternalSignal {
  id: string;
  kind: 'accountStatementCandidate' | 'recurringDocumentCandidate';
  active: boolean;
  display_hint: string;
  confidence: number;
  basis: string[];
  source_as_of: string;
  account_name?: string | null;
  institution_name?: string | null;
  account_type?: string | null;
  account_last_four?: string | null;
  relationship?: ExternalSignalRelationship | null;
}

export interface AcquisitionSource {
  id: string;
  channel: string;
  delivery_mode: string;
  instructions?: string | null;
  portal_url?: string | null;
}

export type SeriesAcquisition = Pick<AcquisitionSource, 'channel' | 'delivery_mode' | 'instructions' | 'portal_url'>;

export interface CoverageOccurrence {
  id: string;
  series_id: string;
  source_correspondent_id: number;
  source_name: string;
  series_name: string;
  kind: DocumentKind;
  period_key: string;
  due_start: string;
  due_end: string;
  importance: 'routine' | 'important' | 'critical';
  grace_period_days: number;
  grace_extended_until?: string | null;
  state: CoverageState;
  fulfilled_document_id?: number | null;
  fulfilled_at?: string | null;
  pending_document_id?: number | null;
  period_document_ids?: number[];
  confirmed_by_user?: boolean;
  confirmation_review_required?: boolean;
  evaluated_at: string;
  schedule_review_required?: boolean;
}

export interface CoveragePeriodReview extends CoverageOccurrence {
  period_document_ids: number[];
}

export interface CoverageOccurrenceDetail {
  occurrence: CoverageOccurrence;
  series: DocumentSeries;
  recent_document_ids: number[];
  human_confirmation?: {
    document_id: number;
    covered_start: string | null;
    covered_end: string | null;
    evidence: {
      rule?: {
        match_series?: boolean;
        match_kind?: boolean;
        match_calendar_period?: boolean;
        required_tag_ids?: number[];
        required_document_type_id?: number | null;
      };
      review?: RecognitionReview;
      acknowledged_conflicts?: RecognitionConflict[];
      paperless?: {
        correspondent?: unknown;
        created?: unknown;
        created_date?: unknown;
        tags?: unknown;
        document_type?: unknown;
      } | null;
    };
    review_required: boolean;
    updated_at: string;
  } | null;
  pending_match?: {
    document_id: number;
    document_date: string | null;
    recognition: RecognitionReview;
    updated_at: string;
  } | null;
}

export interface RecognitionConflict {
  code: 'required_tags' | 'document_type';
  expected: number | number[];
  actual: number | number[] | null;
}

export interface RecognitionReview {
  conflicts: RecognitionConflict[];
  unverified: string[];
  evidence?: {
    covered_dates?: {
      input_revision: string | null;
      freshness: 'not_analyzed' | 'fresh' | 'stale' | 'unavailable';
      status?: 'conclusive' | 'ambiguous' | 'unavailable' | 'error';
      ocr_truncated?: boolean;
      model_input_truncated?: boolean;
      candidates: {
        start_date: string | null;
        end_date: string | null;
        source: 'structured' | 'ocr' | 'llm';
        confidence: 'high' | 'medium' | 'low';
        evidence: string;
      }[];
    };
  };
}

export interface CoverageNearMatch {
  document_id: number;
  title: string;
  document_date?: string | null;
  correspondent_id?: number | null;
  document_type?: string | null;
  already_assigned: boolean;
}

export function humanize(value: string): string {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function formatDate(value?: string | null): string {
  if (!value) return 'Not recorded';
  const parsed = parseApiDate(value);
  return Number.isNaN(parsed.getTime())
    ? value
    : parsed.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

export function sourceDocumentCount(sourceId: number, series: DocumentSeries[]): number {
  return new Set(
    series.filter((item) => item.source_correspondent_id === sourceId).flatMap((item) => item.document_ids),
  ).size;
}
