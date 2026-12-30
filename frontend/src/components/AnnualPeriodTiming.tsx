import { CALENDAR_MONTHS } from '../lib/documentSources';
import { annualPeriodRange } from '../lib/seriesTiming';

export type AnnualPeriodTimingValue = 'after' | 'start';

export default function AnnualPeriodTiming({ value, month, onChange }: {
  value: AnnualPeriodTimingValue;
  month: number | null;
  onChange: (value: AnnualPeriodTimingValue) => void;
}) {
  return <div>
    <label>What year does the annual document cover?
      <select value={value} onChange={(event) => onChange(event.target.value as AnnualPeriodTimingValue)}>
        <option value="after">A calendar year (statement or annual record)</option>
        <option value="start">A year starting in the expected month (subscription invoice)</option>
      </select>
    </label>
    {value === 'start'
      ? <p>{month ? `Example: an invoice expected in ${CALENDAR_MONTHS[month - 1]} 2026 is for ${annualPeriodRange(2026, month)}.` : 'Choose an expected month to see an example.'} Coverage is shown by month, not an exact renewal date.</p>
      : <p>Annual periods are calendar years. Documents expected January–November are associated with the previous year; December is associated with that year.</p>}
  </div>;
}
