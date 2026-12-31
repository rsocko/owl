import { api } from './api';

export type MultipleMatchSettings = { multiple?: 'ask' | 'join'; separator?: string };
export type TagBinding = { name: string; parent: string; mode: 'leaf' | 'full_path' } & MultipleMatchSettings;
export type CustomFieldBinding = { name: string; field_id: number };
export type SubjectBinding = { tag_ids: number[] } & MultipleMatchSettings;
export type TitleResolution = { template: string; values: Record<string, string | null>; choices: Record<string, string[]> };
export type NamingRuleInput = {
  name: string;
  correspondent_id: number | null;
  document_type_id: number | null;
  mode?: 'matching' | 'manual';
  match_tag_id?: number | null;
  match_tag_mode?: 'exact' | 'descendant';
  convention: { template: string; date_basis: 'document_date'; example: string; tag_bindings: TagBinding[]; custom_field_bindings?: CustomFieldBinding[]; queue_enabled?: boolean };
};
export type NamingRule = NamingRuleInput & { id: string; created_at: string; updated_at: string };
export type NamingMetadata = {
  correspondents: { id: number; name: string }[];
  document_types: { id: number; name: string }[];
  tags?: { id: number; name: string }[];
};
export type NamingDraft = {
  document_id: number;
  correspondent_id: number | null;
  document_type_id: number | null;
  document_date: string | null;
  tag_ids: number[];
  custom_fields?: { field: number; value: unknown }[] | null;
};
export type NamingPreview =
  | { status: 'none' }
  | { status: 'suggestion'; rule_id: string; rule_name: string; title: string }
  | { status: 'conflict'; reason: string; rule_names?: string[] }
  | { status: 'series'; series_id: string; series_name: string; reason: string }
  | { status: 'missing'; rule_name: string; missing_fields?: string[]; reason?: string; title_resolution?: TitleResolution | null };
export type NamingReviewFinding = {
  document_id: number | null;
  current_title: string;
  status: 'ready' | 'needs_choice' | 'accepted' | 'match' | 'series' | 'conflict' | 'missing' | 'overridden' | 'none';
  proposed_title?: string;
  preview_id?: string;
  reason?: string;
  title_resolution?: TitleResolution | null;
};
export type NamingReview = {
  rule: NamingRule;
  findings: NamingReviewFinding[];
  next_cursor: string | null;
  total: number;
  writes_enabled: boolean;
};

export const namingRules = {
  list: () => api.get<NamingRule[]>('/api/title-rules'),
  metadata: () => api.get<NamingMetadata>('/api/title-rules/metadata'),
  preview: (body: NamingDraft) => api.post<NamingPreview>('/api/title-rules/preview', body),
  review: (id: string, cursor: string | null) => api.post<NamingReview>(`/api/title-rules/${encodeURIComponent(id)}/title-review`, { cursor }),
  applyReview: (rule: NamingRule, selections: { document_id: number; preview_id: string; title: string; title_choices?: Record<string, string> }[]) =>
    api.post<{ results: { document_id: number; status: 'succeeded' | 'failed'; message: string }[] }>(
      `/api/title-rules/${encodeURIComponent(rule.id)}/title-apply`,
      { expected_updated_at: rule.updated_at, selections },
    ),
  reopenException: (ruleId: string, documentId: number) =>
    api.delete(`/api/title-rules/${encodeURIComponent(ruleId)}/title-exceptions/${documentId}`),
  create: (body: NamingRuleInput) => api.post<NamingRule>('/api/title-rules', body),
  update: (rule: NamingRule, body: NamingRuleInput) => api.put<NamingRule>(
    `/api/title-rules/${encodeURIComponent(rule.id)}`,
    { ...body, expected_updated_at: rule.updated_at },
  ),
  remove: (rule: NamingRule) => api.delete(
    `/api/title-rules/${encodeURIComponent(rule.id)}?expected_updated_at=${encodeURIComponent(rule.updated_at)}`,
  ),
};
