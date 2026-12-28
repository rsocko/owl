import { useState } from 'react';
import { Button } from './ui';
import type { TimingSuggestion } from '../lib/seriesTiming';

export default function SeriesTimingSuggestion({
  suggestion,
  onApply,
  applyNote,
}: {
  suggestion: TimingSuggestion;
  onApply: () => void;
  applyNote?: string;
}) {
  const [ignored, setIgnored] = useState(false);
  if (ignored) return null;

  return (
    <section aria-label="Advisory timing suggestion">
      <h3>Review timing suggestion</h3>
      <p>
        Reviewed document dates suggest day {suggestion.expectedDay} with {suggestion.graceDays} extra
        days, based on {suggestion.periodCount} distinct periods from {suggestion.observedFrom} to
        {' '}{suggestion.observedTo}.
      </p>
      <p>
        A document date may not be when it was available or received. Sparse history, unusual dates,
        or delayed imports can mislead. The suggested extra days include a minimum seven-day buffer
        and can be changed, including to zero. This will not change saved settings or alert timing
        unless you apply, review, and save it.
      </p>
      {applyNote ? <p>{applyNote}</p> : null}
      <Button type="button" onClick={onApply}>Use timing suggestion</Button>
      {' '}<Button type="button" onClick={() => setIgnored(true)}>Ignore</Button>
    </section>
  );
}
