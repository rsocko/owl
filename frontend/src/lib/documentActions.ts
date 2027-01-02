import type { DocumentSummaryModel } from './api';

export interface LinkedActionDocument {
  document_id: number;
  role: string;
  title?: string | null;
  correspondent?: string | null;
  source?: string | null;
  payment_evidence_id?: string | null;
  payment_evidence_state?: 'active' | 'proposed' | 'rejected' | 'removed' | 'replaced' | null;
  payment_evidence_manual_precedence?: boolean;
  payment_evidence_case_id?: string | null;
  payment_evidence_case_revision?: number | null;
  amount?: number | string | null;
  document_date?: string | null;
  document_type?: string | null;
  thumbnail_url?: string | null;
  preview_url?: string | null;
  document_summary?: DocumentSummaryModel;
}

export type DocumentActionType = 'PAY' | 'RESPOND' | 'REVIEW' | 'SCHEDULE' | 'SHARE' | 'SIGN' | 'CANCEL' | 'RENEW' | 'DISPUTE' | 'TASK';
export type DocumentActionStatus = 'completed' | 'dismissed' | 'pending' | 'acknowledged' | 'snoozed' | 'not_an_action';

export interface PaymentProposalCandidate {
  id: string;
  payee: string;
  amount: number;
  currency: string;
  transaction_date: string;
  status: 'posted' | 'pending';
  account_display_name?: string | null;
  account_last_four?: string | null;
  match_reasons?: string[];
  // Proposal candidates are never recorded or reviewable until the action is approved.
  recorded: false;
  rejected?: boolean;
  can_confirm: false;
  can_reject: false;
}

export interface PaymentProposalEvidence {
  action_id: number;
  title: string;
  scope: 'proposal';
  state: 'unchecked' | 'checking' | 'source_unavailable' | 'no_match' | 'multiple_matches' | 'posted_match' | 'pending_match';
  needs_review: boolean;
  search_scheduled: boolean;
  reason: string | null;
  notice?: string;
  criteria: {
    payee: string;
    amount_minor: number;
    currency: string;
    bill_date?: string;
    due_date?: string;
    reference?: string;
  } | null;
  candidates: PaymentProposalCandidate[];
  search_context: Record<string, unknown> | null;
  checked_at: string | null;
}

export interface PaymentReviewSummary {
  document: { state: string; needs_review: boolean };
  actions: Array<{ action_id: number; title: string; state: string; needs_review: boolean }>;
  proposals?: PaymentProposalEvidence[];
}

export interface DocumentAction {
  id: number;
  document_id?: number | null;
  document_title?: string | null;
  action_type?: string | null;
  urgency?: string | null;
  title?: string | null;
  summary?: string | null;
  payee_or_owner?: string | null;
  reference?: string | null;
  due_date?: string | null;
  amount?: number | null;
  document_amount?: number | null;
  document_due_date?: string | null;
  currency?: string | null;
  item_identifier?: string | null;
  human_corrected_fields?: string[];
  field_suggestions?: ActionFieldSuggestion[];
  relationship_rules?: string[] | null;
  confidence?: number | null;
  action_confirmed?: boolean;
  confirmation_warning?: string;
  status?: string | null;
  correspondent?: string | null;
  document_date?: string | null;
  extracted_data?: {
    payment_url?: string | null;
    phone?: string | null;
    email?: string | null;
    reference_number?: string | null;
    links?: Array<{ url: string; label?: string | null; purpose?: string | null }> | null;
  } | null;
  ai_reasoning?: string | null;
  recommended_cta?: {
    id: string;
    label: string;
    url?: string | null;
    phone?: string | null;
    metadata?: Record<string, unknown>;
  } | null;
  version?: number | null;
  is_primary?: boolean;
  origin?: 'inferred' | 'user' | 'analysis_proposal';
  obligation_id?: string | null;
  linked_documents?: LinkedActionDocument[];
  payment_tag?: PaymentTagEvidence | null;
  related_duplicate_evidence?: RelatedDuplicateEvidence[];
  related_payment_evidence?: RelatedPaymentEvidence[];
  history?: Array<{
    id: number;
    event_type?: string | null;
    previous_status?: string | null;
    new_status?: string | null;
    created_at?: string | null;
    details?: { reason?: string; previous_document_id?: number; document_id?: number };
  }>;
}

export interface PaymentTagEvidence {
  state: 'unchecked' | 'fresh' | 'stale' | 'unavailable';
  suggested: boolean;
  dismissed: boolean;
  checked_at: string | null;
}

export interface RelatedDuplicateEvidence {
  document_id: number;
  completed_actions: Array<{ id: number; title: string; action_type: string }>;
  paid: boolean;
  tag_state: 'unchecked' | 'fresh' | 'stale' | 'unavailable';
  checked_at: string | null;
}

export interface RelatedPaymentEvidence {
  document_id: number;
  title: string | null;
  amount: number | null;
  completed_actions: Array<{ id: number; title: string; amount: number | null; completed_at: string | null }>;
  open_action: boolean;
  paid: boolean;
  tag_state: 'unchecked' | 'fresh' | 'stale' | 'unavailable';
  checked_at: string | null;
  obligation_settled: boolean;
  recorded_payments: Array<{ status: string; date: string | null }>;
}

export interface DocumentActionDraft {
  action_type: string;
  urgency: string;
  title: string;
  summary: string;
  payee_or_owner: string;
  amount: string;
  due_date: string;
  reference: string;
  item_identifier?: string;
  currency?: string;
}

export interface ActionFieldSuggestion {
  id: string;
  field: keyof DocumentActionDraft | 'paid_date';
  value: string | number | null;
  current_value: string | number | null;
  source: string;
  reason: string;
}

export const DOCUMENT_ACTION_TYPES: DocumentActionType[] = ['PAY', 'RESPOND', 'REVIEW', 'SCHEDULE', 'SHARE', 'SIGN', 'CANCEL', 'RENEW', 'DISPUTE', 'TASK'];

export const DOCUMENT_ACTION_FIELD_SCHEMA: Record<DocumentActionType, {
  owner?: string;
  due: string;
  reference?: string;
  amount: boolean;
}> = {
  PAY: { owner: 'Payee', due: 'Pay by', reference: 'Invoice or reference', amount: true },
  RESPOND: { owner: 'Recipient', due: 'Respond by', reference: 'Case or reference', amount: false },
  REVIEW: { due: 'Review by', amount: false },
  SCHEDULE: { owner: 'With or provider', due: 'Event date', reference: 'Confirmation or reference', amount: false },
  SHARE: { owner: 'Recipient', due: 'Share by', amount: false },
  SIGN: { owner: 'Counterparty or recipient', due: 'Sign by', reference: 'Agreement or reference', amount: false },
  CANCEL: { owner: 'Owner', due: 'Cancel by', reference: 'Reference', amount: true },
  RENEW: { owner: 'Owner', due: 'Renew by', reference: 'Reference', amount: true },
  DISPUTE: { owner: 'Owner', due: 'Dispute by', reference: 'Reference', amount: true },
  TASK: { owner: 'Owner', due: 'Due date', reference: 'Reference', amount: false },
};

export function normalizeDocumentActionType(value?: string | null): string {
  return value?.trim().toUpperCase() || 'TASK';
}

export function formatDocumentActionType(type: string): string {
  const label = type.toLowerCase().replace(/[_-]+/g, ' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function sortDocumentActionsByUrgency<T extends { urgency?: string | null }>(
  actions: readonly T[],
): T[] {
  const urgencyRank: Record<string, number> = {
    CRITICAL: 0,
    HIGH: 1,
    MEDIUM: 2,
    LOW: 3,
  };
  return actions
    .map((action, index) => ({ action, index }))
    .sort((left, right) => {
      const leftRank = urgencyRank[left.action.urgency?.toUpperCase() ?? ''] ?? 4;
      const rightRank = urgencyRank[right.action.urgency?.toUpperCase() ?? ''] ?? 4;
      return leftRank - rightRank || left.index - right.index;
    })
    .map(({ action }) => action);
}

export function formatActionPhone(value: string): string {
  const phone = value.trim();
  const match = phone.match(/^(\+?[\d\s().-]+?)(\s*(?:ext\.?|x|#)\s*\d+)?$/i);
  if (!match) return value;
  const digits = match[1].replace(/\D/g, '');
  const hasCountryCode = digits.length === 11 && digits.startsWith('1');
  if ((!hasCountryCode && digits.length !== 10) || (phone.startsWith('+') && !hasCountryCode)) return value;
  const national = hasCountryCode ? digits.slice(1) : digits;
  const prefix = hasCountryCode ? (phone.startsWith('+') ? '+1-' : '1-') : '';
  return `${prefix}${national.slice(0, 3)}-${national.slice(3, 6)}-${national.slice(6)}${match[2] || ''}`;
}

export function documentActionFieldSchema(type: string) {
  if (Object.hasOwn(DOCUMENT_ACTION_FIELD_SCHEMA, type)) {
    return DOCUMENT_ACTION_FIELD_SCHEMA[type as DocumentActionType];
  }
  return { owner: 'Owner', due: 'Due date', reference: 'Reference', amount: true };
}

export function documentActionDraft(action?: DocumentAction | null): DocumentActionDraft {
  const urgency = action?.urgency?.toUpperCase() ?? '';
  return {
    action_type: normalizeDocumentActionType(action?.action_type),
    urgency: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(urgency) ? urgency : '',
    title: action?.title || '',
    summary: action?.summary || '',
    payee_or_owner: action?.human_corrected_fields?.includes('payee_or_owner')
      ? action.payee_or_owner || '' : action?.payee_or_owner || action?.correspondent || '',
    amount: action?.amount == null ? '' : String(action.amount),
    due_date: action?.due_date?.slice(0, 10) || '',
    reference: action?.human_corrected_fields?.includes('reference')
      ? action.reference || '' : action?.reference || action?.extracted_data?.reference_number || '',
    ...(action?.item_identifier ? { item_identifier: action.item_identifier } : {}),
    ...(action?.currency ? { currency: action.currency } : {}),
  };
}

export function documentActionMutation(draft: DocumentActionDraft, original?: DocumentAction) {
  if (original && draft.urgency && draft.urgency !== (original.urgency ?? '').toUpperCase()) {
    const { urgency: _urgency, ...otherChanges } = draft;
    const { urgency: _originalUrgency, ...originalFields } = documentActionDraft(original);
    if (JSON.stringify(otherChanges) === JSON.stringify(originalFields)) {
      return { urgency: draft.urgency };
    }
  }
  const schema = documentActionFieldSchema(draft.action_type);
  const unchangedUnknownType = original
    && normalizeDocumentActionType(original.action_type) === draft.action_type
    && !Object.hasOwn(DOCUMENT_ACTION_FIELD_SCHEMA, draft.action_type);
  const amount = schema.amount && draft.amount ? Number(draft.amount) : null;
  const genericType = !['PAY', 'RESPOND', 'REVIEW', 'SCHEDULE', 'SHARE', 'SIGN', 'TASK'].includes(draft.action_type);
  return {
    ...(unchangedUnknownType ? {} : { action_type: draft.action_type }),
    ...(original && draft.urgency && draft.urgency !== (original.urgency ?? '').toUpperCase()
      ? { urgency: draft.urgency } : {}),
    title: draft.title.trim(),
    summary: draft.summary.trim() || null,
    payee_or_owner: schema.owner ? draft.payee_or_owner.trim() || null : null,
    ...(original && (genericType || draft.urgency !== (original.urgency ?? '').toUpperCase())
      && amount === (original.amount ?? null) ? {} : { amount }),
    due_date: draft.due_date || null,
    reference: schema.reference ? draft.reference.trim() || null : null,
    ...(draft.item_identifier !== undefined
      ? { item_identifier: draft.item_identifier.trim() || null } : {}),
    ...(draft.currency !== undefined ? { currency: draft.currency.trim() || null } : {}),
  };
}

export function replacementDocumentId(value: string, paperlessUrl?: string | null): number {
  const input = value.trim();
  let id = input;
  if (!/^\d+$/.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new Error('Enter a positive document ID or a Paperless document URL.');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Enter an HTTP or HTTPS Paperless document URL.');
    }
    if (paperlessUrl && url.origin !== new URL(paperlessUrl).origin) {
      throw new Error('Use a document URL from the connected Paperless instance, or enter its document ID.');
    }
    const match = url.pathname.match(/\/(?:api\/)?documents\/(\d+)(?:\/details)?\/?$/);
    if (!match) throw new Error('Paste a Paperless document URL, not a search or folder URL.');
    id = match[1];
  }
  const parsed = Number(id);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error('Enter a positive document ID.');
  return parsed;
}
