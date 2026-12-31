import { humanize, type DocumentKind, type SourceDocument } from '../lib/documentSources';

export interface SeriesProposal {
  id: string;
  name: string;
  kind: DocumentKind;
  documentIds: number[];
  reviewed: boolean;
  savedId?: string;
}

const kinds: DocumentKind[] = ['statement', 'tax_document', 'renewal', 'invoice', 'bill', 'record', 'receipt', 'paycheck', 'other'];

export function proposeSeries(documents: SourceDocument[], sourceName: string): SeriesProposal[] {
  const groups = new Map<string, SeriesProposal>();
  for (const document of documents) {
    const account = document.account_identifier_display?.trim();
    const type = document.document_type?.trim().toLowerCase();
    const compactType = type?.replace(/[\s_-]/g, '');
    const kind = compactType && ['paystub', 'payslip'].includes(compactType)
      ? 'paycheck'
      : kinds.find((item) => humanize(item).toLowerCase().replace(/[\s_-]/g, '') === compactType);
    if (!account || document.account_identifier_source === 'extraction_failed' || !kind) continue;
    const key = JSON.stringify([account.toLowerCase(), kind]);
    const group = groups.get(key);
    if (group) group.documentIds.push(document.id);
    else groups.set(key, {
      id: key,
      name: `${sourceName} ${humanize(kind)} ${account}`,
      kind,
      documentIds: [document.id],
      reviewed: false,
    });
  }
  return [...groups.values()];
}
