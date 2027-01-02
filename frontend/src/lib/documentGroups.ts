import type { PaperlessTag } from './tags';

export interface DocumentGroup {
  tag_id: number;
  name: string | null;
  path: string[];
  tag_available: boolean;
  status: 'open' | 'closed';
  revision: number;
  updated_at?: string;
  local_count?: number;
  total_count?: number;
  preview_document_id?: number | null;
}

export interface GroupDocument {
  id: number;
  title: string | null;
  created: string | null;
  correspondent_id: number | null;
  correspondent_name: string | null;
  document_type_id: number | null;
  direct: boolean;
  matching_tag_ids: number[];
  matching_paths: string[][];
}

export interface GroupDetail extends DocumentGroup {
  documents: GroupDocument[] | null;
  subgroups: DocumentGroup[];
  writes_enabled: boolean;
}

export interface GroupCatalog {
  groups: DocumentGroup[];
  tags: PaperlessTag[];
  root_tag_id: number | null;
}
