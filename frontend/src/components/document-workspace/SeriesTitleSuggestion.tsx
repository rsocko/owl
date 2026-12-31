import { useEffect, useState } from 'react';
import { endpoints } from '../../lib/api';
import type { SeriesTitleReview } from '../../lib/documentSources';
import { Button } from '../ui';
import TitleChoicePicker from '../TitleChoicePicker';

export default function SeriesTitleSuggestion({ documentId, seriesId, refreshKey }: {
  documentId: number;
  seriesId: string;
  refreshKey: number;
}) {
  const [result, setResult] = useState<SeriesTitleReview | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [choices, setChoices] = useState<Record<string, string>>({});

  useEffect(() => {
    let active = true;
    setResult(null);
    setError('');
    setChoices({});
    void endpoints.documentSources.previewTitleReview(seriesId).then((response) => {
      if (active) setResult(response);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Please try again.');
    });
    return () => { active = false; };
  }, [seriesId, documentId, refreshKey, retry]);

  if (error) return <p role="alert">Series title suggestion could not be loaded: {error}{' '}
    <Button size="sm" onClick={() => setRetry((value) => value + 1)}>Retry title suggestion</Button>
  </p>;
  if (!result) return <p role="status">Checking series title suggestion…</p>;
  const finding = result.findings.find((item) => item.operation.document_id === documentId);
  if (!finding) return null;
  if (finding.title_resolution) return <div><TitleChoicePicker resolution={finding.title_resolution} selected={choices} onChange={setChoices} /><p>Review the title in the series before applying it.</p></div>;
  if (finding.unresolved_violations.length) return <p role="status">Series title suggestion needs{' '}
    {finding.missing_title_fields.length ? finding.missing_title_fields.join(', ') : 'review before it can be suggested'}.
  </p>;
  if (!finding.violations.includes('title_mismatch')) return null;
  return <p role="status">Suggested series title: <strong>{finding.proposed.title}</strong>.{' '}
    Review the title before applying it.
  </p>;
}
