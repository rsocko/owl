import type { DocumentSeries } from '../lib/documentSources';
import { defaultSeriesIcon } from '../lib/seriesIcon';
import { CorrespondentIcon } from './CorrespondentIcon';
import '../styles/correspondents.css';

export function SeriesIcon({ series, value = series.icon }: { series: DocumentSeries; value?: string | null }) {
  return <CorrespondentIcon value={value ?? defaultSeriesIcon(series)}
    imageUrl={`/api/series/${encodeURIComponent(series.id)}/custom-icon`} revision={series.updated_at} />;
}
