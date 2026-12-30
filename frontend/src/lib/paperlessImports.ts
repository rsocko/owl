export interface PaperlessImportTask {
  id: number;
  task_id?: string | null;
  task_type?: string;
  task_type_display?: string | null;
  status: string;
  acknowledged: boolean;
  date_created?: string | null;
  date_started?: string | null;
  date_done?: string | null;
  trigger_source?: string | null;
  trigger_source_display?: string | null;
  input_data?: Record<string, unknown> | null;
  result_data?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface PaperlessImport {
  id: string;
  status: 'open' | 'resolved';
  owl_status: string;
  kind: 'duplicate' | 'failure' | 'revoked';
  duplicate_of: number | null;
  document_title: string | null;
  document_state: 'trash' | 'live' | 'missing' | 'unknown';
  deleted_at?: string | null;
  trash_delay?: number | null;
  task_count: number;
  unavailable_task_count?: number;
  tasks: PaperlessImportTask[];
  history: Array<{ action: string; at: string }>;
  paperless_acknowledged: boolean;
  created_at: string | null;
  deferred_until?: string | null;
  resolved_at: string | null;
  last_synced_at: string | null;
  available: boolean;
  trash_url?: string | null;
}

export interface PaperlessImportsPage {
  items: PaperlessImport[];
  total: number;
  limit: number;
  offset: number;
  available: boolean;
  last_synced_at: string | null;
  sources: string[];
}

export function importFilename(task: PaperlessImportTask | undefined): string {
  const filename = task?.input_data?.filename;
  return typeof filename === 'string' && filename ? filename : task?.task_type === 'consume_file' ? 'Unnamed file' : taskType(task);
}

export function taskType(task: PaperlessImportTask | undefined): string {
  return task?.task_type_display || task?.task_type?.replaceAll('_', ' ') || 'Paperless task';
}

export function trashEligibility(item: PaperlessImport): string | null {
  if (!item.deleted_at || !Number.isInteger(item.trash_delay) || (item.trash_delay ?? -1) < 0) return null;
  const deleted = Date.parse(item.deleted_at);
  if (!Number.isFinite(deleted)) return null;
  const date = new Date(deleted + (item.trash_delay ?? 0) * 86400000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function importSource(task: PaperlessImportTask | undefined): string {
  return task?.trigger_source ? importSourceLabel(task.trigger_source) : task?.trigger_source_display || 'Unknown source';
}

export function importSourceLabel(value: string): string {
  const labels: Record<string, string> = {
    email_consume: 'Email',
    folder_consume: 'Consume folder',
    web_ui: 'Web upload',
    api_upload: 'API upload',
    scheduled: 'Scheduled',
    system: 'System',
    manual: 'Manual',
  };
  return labels[value] || value.replaceAll('_', ' ');
}

export function importOutcome(item: PaperlessImport): string {
  if (item.kind === 'revoked') return 'Cancelled';
  if (item.kind === 'failure') return sortedImportTasks(item)[0]?.task_type === 'consume_file' ? 'Import failed' : 'Task failed';
  return item.document_state === 'trash' ? 'Matches a trashed document' : 'Duplicate';
}

export function importStatus(item: PaperlessImport): string {
  const status = item.paperless_acknowledged ? 'Cleared in Paperless' : 'Needs attention';
  return !item.available || item.unavailable_task_count ? `Last known: ${status}` : status;
}

export function importDate(value: string | null | undefined): string {
  if (!value) return 'Unknown';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function sortedImportTasks(item: PaperlessImport): PaperlessImportTask[] {
  return [...item.tasks].sort((a, b) => (b.date_created || '').localeCompare(a.date_created || '') || b.id - a.id);
}
