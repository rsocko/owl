import type { DocumentSeries } from './documentSources';

export function defaultSeriesIcon(series: Pick<DocumentSeries, 'name' | 'kind'>) {
  if (/\b(credit card|creditcard)\b/i.test(series.name)) return 'lucide:credit-card';
  if (/\bmortgage\b/i.test(series.name)) return 'lucide:house';
  switch (series.kind) {
    case 'statement': return 'lucide:landmark';
    case 'invoice':
    case 'bill': return 'lucide:receipt-text';
    case 'receipt': return 'lucide:receipt';
    case 'tax_document': return 'lucide:file-digit';
    case 'renewal': return 'lucide:calendar-clock';
    default: return 'lucide:files';
  }
}
