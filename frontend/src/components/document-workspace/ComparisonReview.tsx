import { useEffect, useRef, useState, type ReactNode } from 'react';
import { endpoints, type ComparisonAnalysis, type ComparisonSaveField } from '../../lib/api';
import { formatDocumentCurrency } from '../../lib/currency';
import { useCurrencySettings } from '../CurrencySettings';
import { Button } from '../ui';
import AutoAnalyzeToggle from './AutoAnalyzeToggle';
import { comparisonConfidence } from './comparisonConfidence';
import { buildRows, documentCurrency, textQualityRow, type ComparisonCell, type ComparisonRow, type MetadataState, type PageCountState } from './comparisonRows';

const VERDICTS = {
  possibly_same: 'Likely duplicate',
  different: 'Documents appear different',
  uncertain: 'Comparison uncertain',
};

const SKIPPED: Record<string, string> = {
  skipped_existing_value: 'already has a value',
  skipped_human_correction: 'was corrected by a person',
  unavailable: 'field is not available in Paperless',
  not_saved: 'could not be saved',
};

const errorText = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;

function EditableValue({ label, value, display, disabled, onChange }: {
  label: string;
  value: string;
  display: ReactNode;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  return editing ? <input autoFocus aria-label={label} value={draft}
    onChange={(event) => setDraft(event.target.value)}
    onBlur={() => {
      if (draft.trim() && draft.trim() !== value) onChange(draft.trim());
      setEditing(false);
    }}
    onKeyDown={(event) => {
      if (event.key === 'Enter') event.currentTarget.blur();
      if (event.key === 'Escape') { setDraft(value); setEditing(false); }
    }} />
    : <button type="button" className="document-comparison-editable" disabled={disabled}
      aria-label={`Edit ${label}`} onClick={() => { setDraft(value); setEditing(true); }}>{display}</button>;
}

/** Verdict, field table and save bar for one pair. Remount it (by key) when the pair changes. */
export default function ComparisonReview({ ids, headings, leadingRows, metadata, pageCounts, scores, periodValue, autoAnalyze, settingsSaving, settingsError, revision, onAutoAnalyzeChange, onReload }: {
  ids: [number, number];
  headings: [string, string];
  /** Relationship rows, shown above the compared fields whatever the filter. */
  leadingRows?: ReactNode;
  metadata: Record<number, MetadataState>;
  pageCounts: Record<number, PageCountState>;
  scores: Record<number, number | null | undefined>;
  periodValue: (id: number) => { text: string; comparable: string | null } | null;
  autoAnalyze: boolean | null;
  settingsSaving: boolean;
  settingsError: string;
  revision: number;
  onAutoAnalyzeChange: (enabled: boolean) => void;
  onReload: () => void;
}) {
  const [firstId, secondId] = ids;
  const { defaultCurrency } = useCurrencySettings();
  const [checksum, setChecksum] = useState<'same' | 'different' | 'unavailable' | 'checking'>('checking');
  const [ocr, setOcr] = useState<'same' | 'different' | 'insufficient' | 'unavailable' | 'checking'>('checking');
  const [analysis, setAnalysis] = useState<ComparisonAnalysis | null>(null);
  const [lookupDone, setLookupDone] = useState(false);
  const [analysisError, setAnalysisError] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const [showWhy, setShowWhy] = useState(false);
  const [differencesOnly, setDifferencesOnly] = useState(false);
  const [picks, setPicks] = useState<Record<string, boolean>>({});
  const [replacements, setReplacements] = useState<Record<string, boolean>>({});
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const [saveError, setSaveError] = useState('');
  const controllerRef = useRef<AbortController | null>(null);
  const started = useRef(false);

  useEffect(() => {
    let active = true;
    setAnalysis(null);
    setLookupDone(false);
    void endpoints.duplicates.savedComparison(firstId, secondId).then((result) => {
      if (active && result.analysis && !controllerRef.current) setAnalysis((current) => current ?? result.analysis);
    }).catch(() => {
      // A missing saved result only means the analysis has to be run.
    }).finally(() => { if (active) setLookupDone(true); });
    return () => {
      active = false;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
  }, [firstId, secondId, revision]);

  useEffect(() => {
    let active = true;
    setChecksum('checking');
    setOcr('checking');
    void endpoints.duplicates.compareChecksums(firstId, secondId).then(({ status }) => {
      if (active) setChecksum(status);
    }).catch(() => { if (active) setChecksum('unavailable'); });
    void endpoints.duplicates.compareOcr(firstId, secondId).then(({ status }) => {
      if (active) setOcr(status);
    }).catch(() => { if (active) setOcr('unavailable'); });
    return () => { active = false; };
  }, [firstId, secondId, revision]);

  const runAnalysis = (force: boolean) => {
    if (controllerRef.current) return;
    started.current = true;
    const controller = new AbortController();
    controllerRef.current = controller;
    setAnalyzing(true);
    setAnalysisError('');
    setSaveMessage('');
    void endpoints.duplicates.analyzeComparison(firstId, secondId, controller.signal, force).then((result) => {
      if (controller.signal.aborted) return;
      setAnalysis(result);
      setPicks({});
      setReplacements({});
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setAnalysisError(errorText(reason, 'AI comparison failed.'));
    }).finally(() => {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        if (!controller.signal.aborted) setAnalyzing(false);
      }
    });
  };

  useEffect(() => {
    if (!autoAnalyze || !lookupDone || analysis || started.current) return;
    const timer = window.setTimeout(() => runAnalysis(false), 0);
    return () => window.clearTimeout(timer);
    // runAnalysis is recreated each render; the started ref keeps this to one run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoAnalyze, lookupDone, analysis]);

  const rows = [...buildRows({ ids, metadata, pageCounts, analysis, periodValue, edits }), textQualityRow(ids, scores)];
  const confidenceRows = buildRows({ ids, metadata, pageCounts, analysis, periodValue });
  const confidence = comparisonConfidence(confidenceRows, ids, metadata, checksum, ocr, analysis);
  const compared = rows.filter((row) => row.result !== 'unknown');
  const differing = compared.filter((row) => row.result === 'differs');
  const notCompared = rows.filter((row) => row.key !== 'quality' && row.result === 'unknown').length;
  const shown = differencesOnly
    ? rows.filter((row) => row.result === 'differs' || row.cells.some((cell) => cell.conflict))
    : rows;

  const corrected = (index: number, field: ComparisonSaveField) =>
    analysis?.corrected_fields[index === 0 ? 'first' : 'second'].includes(field) ?? false;
  const changes: { document_id: number; field_name: ComparisonSaveField; replace: boolean; value?: string }[] = [];
  let missing = 0;
  let conflicts = 0;
  let replacing = 0;
  let edited = 0;
  for (const row of rows) {
    row.cells.forEach((cell, index) => {
      if (!row.field) return;
      const key = `${ids[index]}:${row.field}`;
      if (edits[key] !== undefined) {
        edited += 1;
        if (!cell.saved) missing += 1;
        if (picks[key] ?? true) changes.push({
          document_id: ids[index], field_name: row.field, replace: true, value: edits[key],
        });
        return;
      }
      if (!cell.page) return;
      if (!cell.saved) {
        missing += 1;
        const wasCorrected = corrected(index, row.field);
        if (picks[key] ?? !wasCorrected) changes.push({ document_id: ids[index], field_name: row.field, replace: wasCorrected });
      } else if (cell.conflict) {
        conflicts += 1;
        if (replacements[key]) {
          replacing += 1;
          changes.push({ document_id: ids[index], field_name: row.field, replace: true });
        }
      }
    });
  }
  const writesDisabled = ids.some((id) => {
    const state = metadata[id];
    return state?.status === 'ready' && state.core.write_enabled === false;
  });

  const save = async () => {
    const expected: Record<number, string> = {};
    for (const { document_id } of changes) {
      const state = metadata[document_id];
      if (state?.status === 'ready') expected[document_id] = state.core.document.modified;
    }
    setSaving(true);
    setSaveError('');
    setSaveMessage('');
    try {
      const { results } = await endpoints.duplicates.saveComparisonValues({
        first_id: firstId, second_id: secondId, changes, expected_modified: expected,
      });
      const saved = results.filter((item) => item.status === 'saved').length;
      setEdits((current) => {
        const remaining = { ...current };
        for (const item of results) {
          if (item.status === 'saved') delete remaining[`${item.document_id}:${item.field_name}`];
        }
        return remaining;
      });
      setReplacements((current) => {
        const remaining = { ...current };
        for (const item of results) {
          if (item.status === 'saved') delete remaining[`${item.document_id}:${item.field_name}`];
        }
        return remaining;
      });
      const skipped = results.filter((item) => item.status !== 'saved').map((item) =>
        `#${item.document_id} ${rows.find((row) => row.field === item.field_name)?.label ?? item.field_name}: ${item.message ?? SKIPPED[item.status] ?? item.status}`);
      setSaveMessage(`Saved ${saved} ${saved === 1 ? 'value' : 'values'} to Paperless.${skipped.length ? ` Not saved — ${skipped.join('; ')}.` : ''}`);
    } catch (reason) {
      setSaveError(errorText(reason, 'The values could not be saved.'));
    } finally {
      setSaving(false);
      onReload();
    }
  };

  const display = (row: ComparisonRow, value: string | null, index: number) => {
    if (row.key !== 'amount' || !value) return value;
    const state = metadata[ids[index]];
    // Stored monetary values may carry their own currency, such as "EUR12.50".
    const [, prefix, amount] = value.match(/^([A-Z]{3})\s*(.+)$/) ?? [null, null, value];
    const savedCurrency = row.cells[index].saved?.match(/^([A-Z]{3})\s*/)?.[1];
    const currency = prefix ?? savedCurrency ?? (state?.status === 'ready' ? documentCurrency(state.core) : null);
    return formatDocumentCurrency(amount, currency, defaultCurrency) ?? value;
  };

  const renderCell = (row: ComparisonRow, cell: ComparisonCell, index: number) => {
    if (cell.state) return <span className="text-muted">{cell.state === 'loading' ? 'Loading…' : 'Unavailable'}</span>;
    if (row.key === 'title') return <>{cell.text}<span className="document-comparison-tag">Saved</span></>;
    if (!row.field) return cell.text ?? <span className="text-muted">—</span>;
    const key = `${ids[index]}:${row.field}`;
    const editable = (value: string | null, visible: string | null) => <EditableValue
      label={`${row.label} on document ${ids[index]}`}
      value={row.key === 'account' ? '' : row.key === 'amount' ? (value ?? '').replace(/^[A-Z]{3}\s*/, '') : value ?? ''}
      display={display(row, visible, index) ?? '—'}
      disabled={writesDisabled || saving}
      onChange={(next) => {
        setEdits((current) => ({ ...current, [key]: next }));
        setPicks((current) => ({ ...current, [key]: true }));
      }} />;
    if (edits[key] !== undefined) return <>{editable(edits[key], cell.text)}
      <span className="document-comparison-tag unsaved">Not saved</span>
      <label className="document-comparison-choice">
        <input type="checkbox" checked={picks[key] ?? true} aria-label={`Save ${row.label} to document ${ids[index]}`}
          onChange={(event) => setPicks((current) => ({ ...current, [key]: event.target.checked }))} />
        save
      </label></>;
    if (!cell.text) return editable(null, null);
    if (!cell.saved) {
      const wasCorrected = corrected(index, row.field);
      return <>{editable(cell.text, cell.text)}<span className="document-comparison-tag unsaved">Not saved</span>
        <label className="document-comparison-choice">
          <input type="checkbox" checked={picks[key] ?? !wasCorrected} aria-label={`Save ${row.label} to document ${ids[index]}`}
            onChange={(event) => setPicks((current) => ({ ...current, [key]: event.target.checked }))} />
          {wasCorrected ? 'save (a person cleared this)' : 'save'}
        </label></>;
    }
    return <>{editable(cell.saved, cell.saved)}<span className="document-comparison-tag">Saved</span>
      {cell.conflict ? <span className="document-comparison-conflict">Page reads {editable(cell.page, cell.page)}
        {corrected(index, row.field) ? ' · the saved value was set by a person' : ''}
        {([false, true] as const).map((replace) => <label key={String(replace)} className="document-comparison-choice">
          <input type="radio" name={`conflict-${key}`} checked={Boolean(replacements[key]) === replace}
            aria-label={`${replace ? 'Use page value' : 'Keep saved'} for ${row.label} on document ${ids[index]}`}
            onChange={() => setReplacements((current) => ({ ...current, [key]: replace }))} />
          {replace ? 'Use page value' : 'Keep saved'}
        </label>)}
      </span> : null}</>;
  };

  const assessment = analysis?.result.assessment;
  return <>
    <section className="document-comparison-verdict" aria-label="Comparison analysis">
      <div className={`document-comparison-signal ${assessment ?? 'none'}`} role="status" aria-atomic="true">
        <strong className="document-comparison-confidence">{confidence.score === null
          ? 'Match confidence unavailable' : `Overall match confidence: ${confidence.score}%`}</strong>
        <span className={`document-comparison-pill ${assessment ?? 'none'}`}>{assessment ? `AI: ${VERDICTS[assessment]}` : 'AI not analyzed'}</span>
      </div>
      <span>{compared.length - differing.length} match · {differing.length} differ</span>
      <button type="button" className="intake-series-link" aria-expanded={showWhy} onClick={() => setShowWhy((value) => !value)}>Why?</button>
      <span className="text-muted" title="Paperless file checksums. Different files can still contain the same document.">
        {analysis ? `Saved analysis · ${new Date(analysis.analyzed_at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · first ${analysis.page_limit} pages`
          : checksum === 'checking' ? 'Checking Paperless checksums…'
          : checksum === 'same' ? 'Checksums match' : checksum === 'different' ? 'Checksums differ' : 'Checksums unavailable'}
        {analysis && checksum === 'same' ? ' · Checksums match' : ''}
      </span>
      <Button size="sm" variant={analysis ? undefined : 'primary'} disabled={analyzing} onClick={() => runAnalysis(Boolean(analysis))}>
        {analyzing ? 'Analyzing…' : analysis ? 'Re-run' : 'Analyze with AI'}
      </Button>
      {analyzing ? <Button size="sm" onClick={() => {
        controllerRef.current?.abort();
        controllerRef.current = null;
        setAnalyzing(false);
        setAnalysisError('Stopped waiting. The gateway or model provider may still process the request.');
      }}>Stop waiting</Button> : null}
      <AutoAnalyzeToggle label="Auto-analyze" inDialog checked={autoAnalyze === true} disabled={autoAnalyze === null || settingsSaving}
        onChange={(enabled) => {
          // Enabling the preference takes effect the next time a comparison opens.
          if (enabled) started.current = true;
          onAutoAnalyzeChange(enabled);
        }} />
      {analyzing ? <p role="status">Analyzing document pages…</p> : null}
      {settingsError ? <p role="alert">Comparison setting unavailable: {settingsError}</p> : null}
      {analysisError ? <p role="alert">{analysisError}</p> : null}
      {showWhy ? <div className="document-comparison-why">
        {confidence.evidence.map((item) => <p key={item}>{item}</p>)}
        {analysis ? <><p>{analysis.result.explanation}</p>
          <p>#{firstId}: {analysis.result.first.description}<br />#{secondId}: {analysis.result.second.description}</p></> : null}
      </div> : null}
    </section>
    <section className="document-comparison-metadata" aria-label="Side by side fields">
      <div className="document-comparison-table-head">
        <h3>Side by side</h3>
        <label className="document-comparison-choice">
          <input type="checkbox" checked={differencesOnly} onChange={(event) => setDifferencesOnly(event.target.checked)} />Differences only
        </label>
        {analysis ? <span className="document-comparison-legend text-muted">
          <span className="document-comparison-tag">Saved</span> on the document <span className="document-comparison-tag unsaved">Not saved</span> found on the page
        </span> : null}
      </div>
      <table>
        <thead><tr><th>Field</th><th>{headings[0]}</th><th>{headings[1]}</th><th>Result</th></tr></thead>
        <tbody>
          {leadingRows}
          {shown.map((row) => <tr key={row.key} className={row.result === 'differs' ? 'differs' : undefined}>
            <th scope="row">{row.label}</th>
            <td>{renderCell(row, row.cells[0], 0)}</td>
            <td>{renderCell(row, row.cells[1], 1)}</td>
            <td>{row.note ? <span className="document-comparison-status match">{row.note}</span>
              : row.key === 'quality' ? null
              : row.result === 'match' ? <span className="document-comparison-status match">✓ Match</span>
              : row.result === 'differs' ? <span className="document-comparison-status differs">≠ Differs</span>
              : row.key === 'period' || row.cells.some((cell) => cell.state) ? null
              : <span className="text-muted">{row.field && !analysis ? 'Not analyzed' : 'Not found'}</span>}</td>
          </tr>)}
          {differencesOnly && !differing.length ? <tr><td colSpan={4}>
            <strong>No differences</strong> in {compared.length} compared {compared.length === 1 ? 'field' : 'fields'}.
            {notCompared ? ` ${notCompared} ${notCompared === 1 ? 'field' : 'fields'} could not be compared.` : ''}
          </td></tr> : null}
        </tbody>
      </table>
      {missing || conflicts || edited ? <div className="document-comparison-savebar">
        {missing || conflicts ? <span>{missing ? `${missing} ${missing === 1 ? 'field' : 'fields'} missing from these documents` : 'Saved values differ from the page'}{replacing ? ` · ${replacing} to replace` : ''}</span> : null}
        <Button size="sm" variant="primary" disabled={!changes.length || saving || writesDisabled} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save to Paperless'}
        </Button>
        {writesDisabled || !edited ? <span className="text-muted">{writesDisabled ? 'Paperless writes are turned off in Settings.' : 'A saved value changes only if you choose the page value.'}</span> : null}
      </div> : null}
      {saveMessage ? <p role="status">{saveMessage}</p> : null}
      {saveError ? <p role="alert">{saveError}</p> : null}
    </section>
  </>;
}
