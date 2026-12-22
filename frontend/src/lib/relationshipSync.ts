import { formatApiDateTime } from './dateTime';

export type RelationshipSyncRun = {
  id: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  attempted: number;
  succeeded: number;
  failed: number;
  remaining: number | null;
  items: Array<{
    relationship_id: string;
    source_document_id: number;
    target_document_id: number;
    relationship_type: string;
    synced: boolean;
    error_code: string | null;
    error: string | null;
  }>;
};

export function formatSyncDate(value: string) {
  return formatApiDateTime(value);
}
