import type { DocumentAction } from './documentActions';

export interface TriageDocument {
  id: number;
  title: string;
  created?: string | null;
  correspondent_name?: string | null;
  document_type_name?: string | null;
  amount?: string | number | null;
}

export interface RelationshipSuggestion {
  document: TriageDocument;
  candidate: {
    document: TriageDocument;
    duplicate_reasons?: string[];
    recommendation: {
      source_document_id: number;
      target_document_id: number;
      relationship_type: string;
      confidence: number | null;
      reason_codes: string[];
      priority_adjustment: number;
      priority_explanation: string;
    };
  };
  fetched_at: string;
  stale: boolean;
  limited: boolean;
  due_date: string | null;
}

export interface MobileTriageResponse {
  related: RelationshipSuggestion[];
  payments: DocumentAction[];
  actions: DocumentAction[];
  prefetch_failures: number;
  prefetch_attempts?: number;
  inbox_prefetch_failed?: boolean;
}

export interface InboxTriageDocument {
  id: number;
  title: string;
  created?: string | null;
  correspondent_name?: string | null;
  document_type_name?: string | null;
}

export type TriageItem =
  | { kind: 'related'; key: string; due: string | null; suggestion: RelationshipSuggestion }
  | { kind: 'payment' | 'action'; key: string; due: string | null; action: DocumentAction }
  | { kind: 'inbox'; key: string; due: null; document: InboxTriageDocument };

export function triageItems(
  data: MobileTriageResponse,
  inbox: InboxTriageDocument[],
  all: boolean,
): TriageItem[] {
  const ready: TriageItem[] = [
    ...data.related.map((suggestion): TriageItem => ({
      kind: 'related',
      key: `related:${[suggestion.document.id, suggestion.candidate.document.id].sort((a, b) => a - b).join(':')}`,
      due: suggestion.due_date,
      suggestion,
    })),
    ...data.payments.map((action): TriageItem => ({
      kind: 'payment', key: `payment:${action.id}`, due: action.due_date ?? null, action,
    })),
  ];
  const paymentIds = new Set(data.payments.map((action) => action.id));
  const manual: TriageItem[] = all ? [
    ...data.actions.filter((action) => !paymentIds.has(action.id)).map((action): TriageItem => ({
      kind: 'action', key: `action:${action.id}`, due: action.due_date ?? null, action,
    })),
    ...inbox.map((document): TriageItem => ({
      kind: 'inbox', key: `inbox:${document.id}`, due: null, document,
    })),
  ] : [];
  return [...ready, ...manual].sort((left, right) => (
    (left.due ?? '9999-99-99').localeCompare(right.due ?? '9999-99-99')
    || Number(left.kind === 'action' || left.kind === 'inbox') - Number(right.kind === 'action' || right.kind === 'inbox')
    || left.key.localeCompare(right.key)
  ));
}
