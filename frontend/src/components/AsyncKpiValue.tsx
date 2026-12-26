import NumberFlow from '@number-flow/react';
import { useLayoutEffect, useRef } from 'react';

const timing = { duration: 250, easing: 'ease-out' };
const format = { useGrouping: false };

export default function AsyncKpiValue({ value, fallback, fallbackLabel }: {
  value: number | null;
  fallback: string;
  fallbackLabel: string;
}) {
  const lastValue = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (value !== null) lastValue.current = value;
  }, [value]);
  const displayValue = value ?? lastValue.current;

  return <strong className="async-kpi-value">
    {value === null ? <>
      <span className="async-kpi-visual" aria-hidden="true">{fallback}</span>
      {fallbackLabel ? <span className="async-kpi-sr-only">{fallbackLabel}</span> : null}
    </> : <span className="async-kpi-sr-only">{value}</span>}
    {displayValue !== null
      ? <NumberFlow className={`async-kpi-number${value === null ? ' async-kpi-number-hidden' : ''}`} value={displayValue} format={format} spinTiming={timing} transformTiming={timing} opacityTiming={timing} aria-hidden="true" />
      : null}
  </strong>;
}
