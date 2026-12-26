import { humanize } from '../lib/documentSources';

export type PeriodEvidence = {
  document_id: number;
  status: 'conclusive' | 'ambiguous' | 'unavailable' | 'error';
  candidates: { start_date: string | null; end_date: string | null; source: 'structured' | 'ocr' | 'llm'; confidence: 'high' | 'medium' | 'low'; evidence: string }[];
  analyzed_at: string;
  input_revision: string;
  source_revision: string;
  ai_status: 'not_needed' | 'used' | 'unavailable' | 'invalid' | 'disabled';
  ocr_truncated: boolean;
  model_input_truncated: boolean;
  stale?: boolean;
};

export type AnalysisFailure = { document_id: number; code: string; message: string };
export type AnalysisResponse = {
  results: PeriodEvidence[];
  failures: AnalysisFailure[];
  retry_document_ids: number[];
  complete: boolean;
};

export function PeriodEvidenceDetails({ result }: { result: PeriodEvidence }) {
  return <>
    <p><strong>{humanize(result.status)}</strong> · AI {humanize(result.ai_status)} · Analyzed {result.analyzed_at}{result.stale ? ' · Stale: source changed since analysis' : ''}</p>
    {result.ai_status === 'unavailable' ? <p>The configured model returned no usable response. Retry if needed.</p> : null}
    {result.ai_status === 'invalid' ? <p>The model response did not pass evidence validation. Retry if needed.</p> : null}
    {result.ai_status === 'disabled' ? <p>AI analysis is disabled. Its configuration must be enabled before retrying with AI.</p> : null}
    {result.ocr_truncated ? <p>OCR scanning or candidate collection was truncated; evidence may be incomplete.</p> : null}
    {result.model_input_truncated ? <p>Not all OCR text was sent to the AI provider; evidence may be incomplete.</p> : null}
    {result.candidates.length ? <ul>{result.candidates.map((candidate, index) => <li key={`${candidate.start_date}:${candidate.end_date}:${index}`}>
      <strong>{candidate.start_date ?? 'Start not provided'} – {candidate.end_date ?? 'End not provided'}</strong> · {humanize(candidate.confidence)} confidence · {humanize(candidate.source)}
      <p>{candidate.evidence}</p>
    </li>)}</ul> : <p>No covered-period evidence was returned.</p>}
  </>;
}
