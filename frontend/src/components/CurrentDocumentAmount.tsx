import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import { formatDocumentCurrency } from '../lib/currency';
import { useCurrencySettings } from './CurrencySettings';

type AmountMetadata = { amount?: string | number | null; currency?: string | null };

export default function CurrentDocumentAmount({
  documentId, refreshKey, prefix = 'Amount: ',
}: { documentId: number; refreshKey?: number | string; prefix?: string }) {
  const { defaultCurrency } = useCurrencySettings();
  const [metadata, setMetadata] = useState<AmountMetadata | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setMetadata(null);
    setFailed(false);
    void Promise.resolve().then(() => endpoints.intake.relationshipMetadata(documentId)).then(
      (value) => { if (active) setMetadata(value); },
      () => { if (active) setFailed(true); },
    );
    return () => { active = false; };
  }, [documentId, refreshKey]);

  if (failed) return <span role="status">Document amount could not be loaded.</span>;
  const amount = formatDocumentCurrency(metadata?.amount, metadata?.currency, defaultCurrency);
  return amount === null ? null : <span>{prefix}{amount}</span>;
}
