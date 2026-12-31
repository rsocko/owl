import { useState } from 'react';
import { api } from '../lib/api';
import { type SourceDocument } from '../lib/documentSources';
import { SourceDocumentList } from './SourceDocumentEvidence';
import { Button } from './ui';
import { useDocumentRangeSelection } from '../hooks/useDocumentRangeSelection';

type PreviewDocument = {
  id: number;
  title: string | null;
  created: string | null;
  latest_run: {
    status: string;
    attempted_at: string | null;
  } | null;
};
type Suggestion = {
  field_name: string;
  value: string | number | null;
  confidence: number;
  evidence: string;
  existing_value: string | number | null;
  has_existing_value: boolean;
  has_human_correction: boolean;
};
type ExtractionResult = {
  document_id: number;
  title: string;
  source_modified: string;
  completed_at: string;
  fields: Suggestion[];
};
type ApplyResult = {
  field_name: string;
  status: string;
  saved_to_owl?: boolean;
  saved_to_paperless?: boolean;
  value?: string | number | null;
  message?: string;
};
type Scope = { correspondent_id: number; document_ids?: number[] };

const base = '/api/metadata-extraction';
const formatError = (error: unknown) => error instanceof Error ? error.message : 'The request could not be completed.';
const fieldLabel = (name: string) => name.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());

export default function MetadataOnlyBatchExtraction({ correspondentId, documents, initialDocumentIds }: {
  correspondentId: number;
  documents: SourceDocument[];
  initialDocumentIds?: number[];
}) {
  const [mode, setMode] = useState<'correspondent' | 'selected'>(initialDocumentIds?.length ? 'selected' : 'correspondent');
  const [picked, setPicked] = useState<number[]>(initialDocumentIds?.slice(0, 50) ?? []);
  const selectRange = useDocumentRangeSelection<number>();
  const [search, setSearch] = useState('');
  const [preview, setPreview] = useState<PreviewDocument[] | null>(null);
  const [previewScope, setPreviewScope] = useState<Scope | null>(null);
  const [checked, setChecked] = useState<number[]>([]);
  const [results, setResults] = useState<Record<number, ExtractionResult>>({});
  const [failures, setFailures] = useState<Record<number, string>>({});
  const [selectedFields, setSelectedFields] = useState<Record<number, string[]>>({});
  const [applied, setApplied] = useState<Record<number, ApplyResult[]>>({});
  const [busy, setBusy] = useState<'preview' | 'extract' | number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const matching = documents.filter((document) =>
    `${document.title} ${document.id} ${document.document_type ?? ''}`
      .toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => Number(initialDocumentIds?.includes(b.id) ?? false) - Number(initialDocumentIds?.includes(a.id) ?? false));
  const selectedLabel = picked.length === 1
    ? `Selected: ${documents.find((document) => document.id === picked[0])?.title ?? `Document #${picked[0]}`}`
    : `${picked.length} selected`;
  const selection = <div>
    <label>Find documents<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Title, ID or type" /></label>
    <p>{picked.length} selected. Choose up to 50.</p>
    <SourceDocumentList documents={matching} selected={picked} onSelect={(id, selected, event) => {
      const next = selectRange(id, selected, event, matching.map((document) => document.id), new Set(picked));
      if (next.size > 50) {
        setError('Select no more than 50 documents. Narrow the range and try again.');
        return;
      }
      setPicked([...next]);
      resetPreview();
    }} onPreview={() => undefined} />
  </div>;

  function resetPreview() {
    setPreview(null);
    setPreviewScope(null);
    setChecked([]);
    setResults({});
    setFailures({});
    setSelectedFields({});
    setApplied({});
    setError(null);
  }

  async function loadPreview() {
    if (busy || (mode === 'selected' && (!picked.length || picked.length > 50))) return;
    const scope: Scope = { correspondent_id: correspondentId };
    if (mode === 'selected') scope.document_ids = [...picked];
    resetPreview();
    setBusy('preview');
    try {
      const response = await api.post<{ documents: PreviewDocument[]; truncated: boolean }>(
        `${base}/preview`,
        scope,
      );
      setPreview(response.documents);
      setPreviewScope(scope);
      setChecked(response.documents.map((document) => document.id));
      if (response.truncated) {
        setError('Only the first 50 matching documents are shown. Select documents explicitly to process another subset.');
      }
    } catch (reason) {
      setError(`Preview failed: ${formatError(reason)}`);
    } finally {
      setBusy(null);
    }
  }

  async function extract() {
    if (!previewScope || !checked.length || busy) return;
    setBusy('extract');
    setError(null);
    try {
      const response = await api.post<{
        results: ExtractionResult[];
        failures: { document_id: number; message: string }[];
      }>(`${base}/run`, { ...previewScope, document_ids: checked });
      const nextResults = Object.fromEntries(response.results.map((result) => [result.document_id, result]));
      const nextFailures = Object.fromEntries(response.failures.map((failure) => [failure.document_id, failure.message]));
      setResults(nextResults);
      setFailures(nextFailures);
      setApplied({});
      setSelectedFields(Object.fromEntries(response.results.map((result) => [
        result.document_id,
        result.fields
          .filter((field) => !field.has_existing_value && !field.has_human_correction)
          .map((field) => field.field_name),
      ])));
    } catch (reason) {
      setError(`Metadata-only extraction did not complete: ${formatError(reason)}`);
    } finally {
      setBusy(null);
    }
  }

  async function apply(result: ExtractionResult) {
    const fieldNames = selectedFields[result.document_id] ?? [];
    if (!fieldNames.length || busy) return;
    setBusy(result.document_id);
    setError(null);
    try {
      const response = await api.post<{ results: ApplyResult[] }>(`${base}/apply`, {
        document_id: result.document_id,
        field_names: fieldNames,
        expected_modified: result.source_modified,
      });
      setApplied((current) => ({ ...current, [result.document_id]: response.results }));
    } catch (reason) {
      setError(`Could not apply metadata for document #${result.document_id}: ${formatError(reason)}`);
    } finally {
      setBusy(null);
    }
  }

  return <section className="historical-analysis" aria-label="Metadata-only batch extraction">
    <h3>Metadata-only extraction</h3>
    <p>Extract suggestions without running Action Queue analysis. Review each field before applying; populated fields and human corrections are protected. Covered-period evidence is reviewed separately above.</p>
    <fieldset className="historical-fields" disabled={busy !== null}>
      <label>Documents to preview<select value={mode} onChange={(event) => {
        setMode(event.target.value as typeof mode);
        resetPreview();
      }}>
        <option value="correspondent">Correspondent documents</option>
        <option value="selected">Select documents</option>
      </select></label>
      {mode === 'selected' ? initialDocumentIds?.length
        ? <details><summary>{selectedLabel} · Change selection</summary>{selection}</details>
        : selection : null}
    </fieldset>
    <Button disabled={busy !== null || (mode === 'selected' && (!picked.length || picked.length > 50))} onClick={() => void loadPreview()}>
      {busy === 'preview' ? 'Preparing preview…' : 'Preview metadata scope'}
    </Button>
    {error ? <p role="alert">{error}</p> : null}
    {preview ? <div className="historical-preview">
      <h4>Review extraction scope</h4>
      <p>{preview.length} documents shown. Choose which documents to process. Previous extraction status is shown when available.</p>
      <fieldset className="historical-document-list" disabled={busy !== null}>
        <legend>Documents included</legend>
        {preview.map((document) => <label key={document.id}>
          <input type="checkbox" checked={checked.includes(document.id)} onChange={() => {
            setChecked((current) => current.includes(document.id)
              ? current.filter((id) => id !== document.id)
              : [...current, document.id]);
          }} />
          <span><strong>{document.title || `Document #${document.id}`}</strong>
            <small>{document.created || 'Date unavailable'} · Paperless #{document.id}
              {document.latest_run ? ` · Last extraction: ${document.latest_run.status}${document.latest_run.attempted_at ? ` at ${document.latest_run.attempted_at}` : ''}` : ' · Never extracted'}
            </small>
          </span>
        </label>)}
      </fieldset>
      <Button variant="primary" disabled={!checked.length || busy !== null} onClick={() => void extract()}>
        {busy === 'extract' ? 'Extracting metadata…' : `Extract metadata for ${checked.length}`}
      </Button>
      {busy === 'extract' ? <p role="status">Extracting metadata only. No Action Queue actions or series decisions will be changed.</p> : null}
      {checked.map((documentId) => {
        const result = results[documentId];
        const document = preview.find((item) => item.id === documentId);
        const failure = failures[documentId];
        if (!result && !failure) return null;
        const selected = selectedFields[documentId] ?? [];
        const applyResults = applied[documentId] ?? [];
        return <article className="historical-result" key={documentId}>
          <h5>{result?.title ?? document?.title ?? `Document #${documentId}`}</h5>
          {failure ? <p role="alert">{failure}</p> : null}
          {result && !result.fields.length ? <p>No metadata suggestions were found. Last attempted {result.completed_at}.</p> : null}
          {result?.fields.map((field) => {
            const appliedResult = applyResults.find((item) => item.field_name === field.field_name);
            return <div className="analysis-suggestion" key={field.field_name}>
              {!field.has_existing_value && !field.has_human_correction ? <input
                aria-label={`Select ${fieldLabel(field.field_name)} for document ${documentId}`}
                type="checkbox"
                checked={selected.includes(field.field_name)}
                disabled={Boolean(appliedResult) || busy !== null}
                onChange={() => setSelectedFields((current) => ({
                  ...current,
                  [documentId]: selected.includes(field.field_name)
                    ? selected.filter((name) => name !== field.field_name)
                    : [...selected, field.field_name],
                }))}
              /> : null}
              <div><strong>{fieldLabel(field.field_name)}</strong>
                <p>Suggestion: {field.value ?? '—'} · Confidence {Math.round(field.confidence)}%</p>
                <p>Evidence: {field.evidence || 'Deterministic labeled identifier match.'}</p>
                {field.has_existing_value ? <p>Existing Paperless value: {field.existing_value}. Not selected for overwrite.</p> : null}
                {field.has_human_correction ? <p>A human correction exists. Not selected for overwrite.</p> : null}
                {appliedResult ? <p role="status">{appliedResult.status}
                  {appliedResult.saved_to_owl ? ' · Saved to OWL' : ''}
                  {appliedResult.saved_to_paperless ? ' · Saved to Paperless' : ''}
                  {appliedResult.message ? ` · ${appliedResult.message}` : ''}
                </p> : null}
              </div>
            </div>;
          })}
          {result?.fields.length && selected.length ? <Button disabled={busy !== null} onClick={() => void apply(result)}>
            {busy === documentId ? 'Applying…' : `Apply ${selected.length} selected field${selected.length === 1 ? '' : 's'}`}
          </Button> : null}
        </article>;
      })}
    </div> : null}
  </section>;
}
