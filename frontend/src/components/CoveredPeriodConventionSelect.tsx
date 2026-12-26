import type { DocumentExpectation } from '../lib/documentSources';

type Convention = NonNullable<DocumentExpectation['covered_period_convention']>;

export default function CoveredPeriodConventionSelect({ value, onChange }: {
  value: Convention | '';
  onChange: (value: Convention) => void;
}) {
  return <label>How should a covered date range be labeled?
    <select value={value} onChange={(event) => onChange(event.target.value as Convention)}>
      <option value="" disabled>Choose a convention</option>
      <option value="start_date">Use the start date</option>
      <option value="end_date">Use the end date</option>
      <option value="ask_me">Ask me for each document</option>
    </select>
  </label>;
}
