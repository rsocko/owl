import { ArrowLeft } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { Button } from '../components/ui';
import CoveredPeriodConventionSelect from '../components/CoveredPeriodConventionSelect';
import AnnualPeriodTiming, { type AnnualPeriodTimingValue } from '../components/AnnualPeriodTiming';
import SeriesIconSettings from '../components/SeriesIconSettings';
import SeriesTimingSuggestion from '../components/SeriesTimingSuggestion';
import LoadingSkeleton from '../components/LoadingSkeleton';
import PaidFromLookup from '../components/PaidFromLookup';
import SeriesAcquisitionFields from '../components/SeriesAcquisitionFields';
import SeriesTitlePlaceholderFields from '../components/SeriesTitlePlaceholderFields';
import { endpoints } from '../lib/api';
import { CALENDAR_MONTHS, humanize, type CadenceFrequency, type DocumentExpectation, type DocumentKind, type DocumentSeries, type ExternalSignal, type SeriesSchedule, type SourceDocument } from '../lib/documentSources';
import { quarterlyTimingExample, recurringExpectedMonths, suggestSeriesTiming } from '../lib/seriesTiming';
import { memberDocumentDates } from '../lib/seriesDocumentDates';
import { DEFAULT_SERIES_TITLE_TEMPLATE, seriesTitleExample, titlePlaceholderNames } from '../lib/seriesTitleExample';
import './SeriesSettings.css';
import TagSelect from '../components/tags/TagSelect';
import TitleCustomFieldBindings from '../components/TitleCustomFieldBindings';

type SettingsData = {
  series: DocumentSeries;
};
type DocumentHistory = {
  documents: SourceDocument[];
  loading: boolean;
  unavailable: boolean;
};
type CalendarRule = NonNullable<DocumentExpectation['calendar_rule']> & {
  expected_month?: number | null;
  expected_quarter?: number | null;
  tax_year_offset?: number | null;
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'The request could not be completed.';
}

export default function SeriesSettings() {
  const { seriesId = '' } = useParams();
  return <SeriesSettingsPanel seriesId={seriesId} />;
}

type SettingsSection = 'general' | 'icon' | 'payment' | 'monitoring' | 'recognition' | 'acquisition' | 'filing';

const settingsSections: { id: SettingsSection; label: string; targetId: string }[] = [
  { id: 'general', label: 'General', targetId: 'series-general' },
  { id: 'icon', label: 'Icon', targetId: 'series-icon' },
  { id: 'payment', label: 'Payment', targetId: 'series-payment' },
  { id: 'monitoring', label: 'Monitoring', targetId: 'schedule-monitoring' },
  { id: 'recognition', label: 'Recognition', targetId: 'schedule-recognition' },
  { id: 'acquisition', label: 'Acquisition & retrieval', targetId: 'schedule-acquisition' },
  { id: 'filing', label: 'Naming & filing', targetId: 'schedule-filing' },
];

function sectionForHash(hash: string): SettingsSection | null {
  const targetId = hash.slice(1);
  if (targetId === 'series-schedules') return 'monitoring';
  return settingsSections.find((section) => section.targetId === targetId)?.id ?? null;
}

export function SeriesSettingsPanel({ seriesId, embedded = false, onSeriesChanged, initialSeries, documentHistory }: {
  seriesId: string;
  embedded?: boolean;
  onSeriesChanged?: (saved: DocumentSeries) => void;
  initialSeries?: DocumentSeries;
  documentHistory?: DocumentHistory;
}) {
  const { hash } = useLocation();
  const [data, setData] = useState<SettingsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [seriesSaving, setSeriesSaving] = useState(false);
  const [activeSection, setActiveSection] = useState<SettingsSection>('general');
  const [dirtySections, setDirtySections] = useState<Partial<Record<SettingsSection, boolean>>>({});
  const tabRefs = useRef<Partial<Record<SettingsSection, HTMLButtonElement | null>>>({});
  const initialSeriesRef = useRef(initialSeries);
  initialSeriesRef.current = initialSeries;
  const [loadedHistory, setLoadedHistory] = useState<DocumentHistory>({
    documents: [], loading: true, unavailable: false,
  });

  useEffect(() => {
    setActiveSection('general');
    setDirtySections({});
  }, [seriesId]);

  useEffect(() => {
    let active = true;
    setData(null);
    setLoading(true);
    setError(null);
    setLoadedHistory({ documents: [], loading: true, unavailable: false });
    const load = async () => {
      try {
        const allSeries = await (initialSeriesRef.current?.id === seriesId && attempt === 0
            ? Promise.resolve([initialSeriesRef.current])
            : endpoints.documentSources.series() as Promise<DocumentSeries[]>);
        const series = allSeries.find((item) => item.id === seriesId);
        if (!series) throw new Error('This series could not be found. Return to Document Coverage or retry.');
        if (active) setData({ series });
      } catch (requestError) {
        if (active) setError(errorMessage(requestError));
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => { active = false; };
  }, [seriesId, attempt]);

  const hasExternalHistory = documentHistory !== undefined;
  const historySeriesId = data?.series.id;
  const historyCorrespondentId = data?.series.source_correspondent_id;
  useEffect(() => {
    if (hasExternalHistory || loading || historySeriesId !== seriesId || historyCorrespondentId === undefined) return;
    let active = true;
    setLoadedHistory({ documents: [], loading: true, unavailable: false });
    void (endpoints.documentSources.documents(historyCorrespondentId) as Promise<SourceDocument[]>)
      .then((documents) => {
        if (active) setLoadedHistory({ documents, loading: false, unavailable: false });
      })
      .catch(() => {
        if (active) setLoadedHistory({ documents: [], loading: false, unavailable: true });
      });
    return () => { active = false; };
  }, [seriesId, historySeriesId, historyCorrespondentId, loading, hasExternalHistory]);
  const history = documentHistory ?? loadedHistory;

  const loadedSeriesId = data?.series.id;
  useEffect(() => {
    if (loading || !loadedSeriesId || !hash) return;
    const section = sectionForHash(hash);
    if (section) setActiveSection(section);
  }, [loadedSeriesId, hash, loading]);
  useEffect(() => {
    if (loading || !loadedSeriesId || !hash) return;
    const target = document.getElementById(hash.slice(1));
    target?.scrollIntoView?.();
    target?.focus({ preventScroll: true });
  }, [activeSection, loadedSeriesId, hash, loading]);

  const updateSaved = useCallback((saved: DocumentSeries, fields: (keyof DocumentSeries)[] = [
    'name', 'icon', 'paid_from_account_id', 'expected_payment_mode', 'schedule', 'schedule_updated_at',
    'schedule_review_required', 'migration_review_required', 'updated_at',
  ]) => {
    setData((current) => current && ({
      ...current,
      series: {
        ...current.series,
        ...Object.fromEntries(fields.map((field) => [field, saved[field]])),
        document_ids: current.series.document_ids,
        membership_revision: current.series.membership_revision,
      },
    }));
    onSeriesChanged?.(saved);
  }, [onSeriesChanged]);

  const markDirty = useCallback((section: SettingsSection, dirty: boolean) => {
    setDirtySections((current) => current[section] === dirty ? current : { ...current, [section]: dirty });
  }, []);
  const markGeneralDirty = useCallback((dirty: boolean) => markDirty('general', dirty), [markDirty]);
  const markIconDirty = useCallback((dirty: boolean) => markDirty('icon', dirty), [markDirty]);
  const markPaymentDirty = useCallback((dirty: boolean) => markDirty('payment', dirty), [markDirty]);
  const reloadSettings = useCallback(() => setAttempt((value) => value + 1), []);

  const activateSection = (section: SettingsSection, focus = false) => {
    setActiveSection(section);
    if (focus) requestAnimationFrame(() => tabRefs.current[section]?.focus());
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, section: SettingsSection) => {
    const index = settingsSections.findIndex((item) => item.id === section);
    const next = event.key === 'ArrowRight' ? (index + 1) % settingsSections.length
      : event.key === 'ArrowLeft' ? (index - 1 + settingsSections.length) % settingsSections.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? settingsSections.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    activateSection(settingsSections[next].id, true);
  };

  const back = `/coverage/series/${encodeURIComponent(seriesId)}`;
  const content = loading ? <LoadingSkeleton label="Loading series settings…" variant="form" rows={3} /> : error ? (
    <section className="series-settings-state" role="alert">
      <h1>Could not load series settings</h1><p>{error}</p>
      <Button onClick={() => setAttempt((value) => value + 1)}>Retry</Button>
      {' '}<Link to="/coverage">Document Coverage</Link>
    </section>
  ) : data ? (
    <>
      {!embedded ? <header className="series-settings-header">
        <h1>{data.series.name}</h1>
        <p>{humanize(data.series.kind)} series · Settings</p>
      </header> : null}
      {data.series.migration_review_required ? <MigrationReview series={data.series}
        onSaved={(saved) => updateSaved(saved, ['migration_review_required'])} /> : null}
      <div className="series-settings-layout">
        <nav className="series-settings-nav" role="tablist" aria-label="Series settings sections" aria-orientation="horizontal">
          {settingsSections.map((section) => {
            const dirty = Boolean(dirtySections[section.id]);
            const active = activeSection === section.id;
            return <button
              key={section.id}
              ref={(element) => { tabRefs.current[section.id] = element; }}
              type="button"
              role="tab"
              id={`settings-tab-${section.id}`}
              aria-controls={`settings-panel-${section.id}`}
              aria-selected={active}
              aria-label={dirty ? `${section.label}, unsaved changes` : section.label}
              tabIndex={active ? 0 : -1}
              onClick={() => activateSection(section.id)}
              onKeyDown={(event) => handleTabKeyDown(event, section.id)}
            >
              <span>{section.label}</span>{dirty ? <span className="series-settings-dirty">Unsaved</span> : null}
            </button>;
          })}
        </nav>
        <div className="series-settings-content">
          {settingsSections.slice(0, 3).map((section) => <section
            key={section.id}
            className="series-settings-panel"
            id={`settings-panel-${section.id}`}
            role="tabpanel"
            aria-labelledby={`settings-tab-${section.id}`}
            tabIndex={-1}
            hidden={activeSection !== section.id}
          >
            {section.id === 'general' ? <GeneralSettings key={data.series.id}
              series={data.series} saving={seriesSaving} setSaving={setSeriesSaving} onSaved={(saved) => updateSaved(saved, ['name', 'updated_at'])}
              onDraftChange={markGeneralDirty}
            /> : null}
            {section.id === 'icon' ? <div id="series-icon" tabIndex={-1}>
              <SeriesIconSettings key={data.series.id} series={data.series} saving={seriesSaving} setSaving={setSeriesSaving} onSaved={(saved) => updateSaved(saved, ['icon', 'updated_at'])}
                onReload={reloadSettings} onDraftChange={markIconDirty} />
            </div> : null}
            {section.id === 'payment' ? <PaymentSettings key={data.series.id}
              series={data.series} documents={history.documents} saving={seriesSaving} setSaving={setSeriesSaving} onSaved={(saved) => updateSaved(saved, ['paid_from_account_id', 'expected_payment_mode', 'updated_at'])}
              onDraftChange={markPaymentDirty}
            /> : null}
          </section>)}
          <ScheduleEditor key={data.series.id} activeSection={activeSection} series={data.series} schedule={data.series.schedule ?? null}
            documents={history.documents}
            onSaved={(saved) => updateSaved(saved, ['schedule', 'schedule_updated_at', 'schedule_review_required', 'updated_at'])}
            onDraftChange={markDirty}
            documentHistoryLoading={history.loading} documentHistoryUnavailable={history.unavailable} />
        </div>
      </div>
      <p className="series-settings-correspondent-link">Correspondent relationships and lifecycle are managed separately. <Link to={`/correspondents-home/${data.series.source_correspondent_id}`}>Open correspondent workspace</Link></p>
    </>
  ) : null;
  return (
    embedded
      ? <section className="series-settings series-settings-embedded" aria-label={data ? `Settings for ${data.series.name}` : 'Series settings'}>{content}</section>
      : <main className="series-settings"><Link className="series-settings-back" to={back}><ArrowLeft aria-hidden="true" /> Back to series</Link>{content}</main>
  );
}

function MigrationReview({ series, onSaved }: { series: DocumentSeries; onSaved: (series: DocumentSeries) => void }) {
  const navigate = useNavigate();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const complete = async () => {
    setSaving(true);
    setError('');
    try {
      onSaved(await endpoints.documentSources.completeSeriesMigrationReview(series.id));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };
  const discard = async () => {
    if (!window.confirm('Delete this migrated series, its schedule, period history, and schedule links? Paperless documents will not be deleted.')) return;
    setSaving(true);
    setError('');
    try {
      await endpoints.documentSources.discardMigratedSeries(series.id);
      navigate(`/correspondents-home/${series.source_correspondent_id}`, { replace: true });
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };
  return <section id="series-migration-review" tabIndex={-1} className="series-settings-state">
    <h2>Review migrated series</h2>
    <p>Monitoring is paused. Review the schedule, membership, and period matches before completing this review.</p>
    {error ? <p role="alert">{error}</p> : null}
    <Button disabled={saving} onClick={() => void complete()}>Complete migration review</Button>
    {' '}<Button disabled={saving} onClick={() => void discard()}>Delete migrated series</Button>
  </section>;
}

function CreateSchedule({ series, documents, onSaved, onDraftChange }: {
  series: DocumentSeries;
  documents: SourceDocument[];
  onSaved: (series: DocumentSeries) => void;
  onDraftChange?: (dirty: boolean) => void;
}) {
  const [mode, setMode] = useState<'recurring' | 'one_off' | 'irregular'>('recurring');
  const [frequency, setFrequency] = useState<CadenceFrequency>('monthly');
  const [day, setDay] = useState('1');
  const [expectedDays, setExpectedDays] = useState<[string, string]>(['1', '15']);
  const [firstPayday, setFirstPayday] = useState('');
  const [grace, setGrace] = useState('0');
  const [anchor, setAnchor] = useState('');
  const [annualPeriodTiming, setAnnualPeriodTiming] = useState<AnnualPeriodTimingValue>('after');
  const [dueStart, setDueStart] = useState('');
  const [dueEnd, setDueEnd] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [touched, setTouched] = useState(false);
  useEffect(() => { onDraftChange?.(touched); }, [onDraftChange, touched]);
  const timingSuggestion = suggestSeriesTiming(
    documents.filter((document) => series.document_ids.includes(document.id)),
    frequency,
  );
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (mode === 'recurring' && frequency === 'semi_monthly' && Number(expectedDays[0]) === Number(expectedDays[1])) {
      setError('Choose two different expected pay days.');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const schedule = {
        expectation_mode: mode,
        status: 'confirmed',
        monitoring_mode: 'none',
        grace_period_days: Number(grace),
        evidence: { source: 'user' },
        ...(mode === 'recurring' ? {
          cadence: {
            frequency, ...(frequency === 'semi_monthly' ? { expected_days: expectedDays.map(Number) } : {}),
            ...(frequency === 'biweekly' ? { start_date: firstPayday } : {}),
            ...(frequency === 'semi_monthly' || frequency === 'biweekly' ? {} : { expected_day: Number(day) }),
            grace_period_days: 0,
            ...(['quarterly', 'semi_annual', 'annual'].includes(frequency) ? { anchor: { version: 1, month: Number(anchor) } } : {}),
            ...(frequency === 'annual' ? { annual_period_timing: annualPeriodTiming } : {}),
          },
        } : mode === 'one_off' ? {
          calendar_rule: { rule_type: 'one_off', occurrence_id: dueStart, due_start: dueStart, due_end: dueEnd, occurrence_status: 'pending' },
        } : {}),
      };
      onDraftChange?.(false);
      onSaved(await endpoints.documentSources.createSeriesSchedule(series.id, schedule));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };
  const discard = () => {
    setMode('recurring');
    setFrequency('monthly');
    setDay('1');
    setExpectedDays(['1', '15']);
    setFirstPayday('');
    setGrace('0');
    setAnchor('');
    setAnnualPeriodTiming('after');
    setDueStart('');
    setDueEnd('');
    setError('');
    setTouched(false);
  };
  return <form onSubmit={(event) => void save(event)}>
    <h2>Create schedule</h2>
    <div className="series-settings-fields">
      <label>Schedule type<select value={mode} onChange={(event) => { setMode(event.target.value as typeof mode); setTouched(true); }}>
        <option value="recurring">Recurring</option><option value="one_off">One-time</option><option value="irregular">Irregular</option>
      </select></label>
      {mode === 'recurring' ? <>
        <label>Frequency<select value={frequency} onChange={(event) => { const next = event.target.value as typeof frequency; setFrequency(next); setAnchor(next === 'quarterly' ? '3' : next === 'semi_annual' ? '6' : ''); setTouched(true); }}>
          <option value="monthly">Monthly</option><option value="semi_monthly">Twice a month</option><option value="biweekly">Every 2 weeks</option><option value="quarterly">Quarterly</option><option value="semi_annual">Every 6 months</option><option value="annual">Annual</option>
        </select></label>
        {frequency === 'semi_monthly' ? expectedDays.map((value, index) => <label key={index}>Expected payday {index + 1}<input type="number" min="1" max="31" required value={value} onChange={(event) => { setExpectedDays((current) => current.map((date, dateIndex) => dateIndex === index ? event.target.value : date) as [string, string]); setTouched(true); }} /></label>) : null}
        {frequency === 'biweekly' ? <label>First expected payday<input type="date" required value={firstPayday} onChange={(event) => { setFirstPayday(event.target.value); setTouched(true); }} /></label> : null}
        {!['semi_monthly', 'biweekly'].includes(frequency) ? <label>Expected near day<input type="number" min="1" max="31" required value={day} onChange={(event) => { setDay(event.target.value); setTouched(true); }} /></label> : null}
        <label>Schedule grace period (days)<input type="number" min="0" max="365" required value={grace} onChange={(event) => { setGrace(event.target.value); setTouched(true); }} /></label>
        {['quarterly', 'semi_annual', 'annual'].includes(frequency) ? <label>One expected month<select required value={anchor} onChange={(event) => { setAnchor(event.target.value); setTouched(true); }}>
          <option value="">Choose a month</option>{CALENDAR_MONTHS.map((month, index) => <option key={month} value={index + 1}>{month}</option>)}
        </select></label> : null}
      </> : mode === 'one_off' ? <>
        <label>Availability window starts<input type="date" required value={dueStart} max={dueEnd || undefined} onChange={(event) => { setDueStart(event.target.value); setTouched(true); }} /></label>
        <label>Availability window ends<input type="date" required value={dueEnd} min={dueStart || undefined} onChange={(event) => { setDueEnd(event.target.value); setTouched(true); }} /></label>
      </> : null}
    </div>
    {mode === 'recurring' && ['quarterly', 'semi_annual', 'annual'].includes(frequency) ? <p>Choose a month when documents are expected, often the month on the document date, not a payment due date. {anchor ? `Expected months: ${recurringExpectedMonths(frequency, Number(anchor))}.` : ''} {frequency === 'quarterly' ? quarterlyTimingExample(Number(anchor), Number(day)) : null} OWL compares document dates with this window and uses it for monitoring. Schedule grace delays the alert; it does not extend the window.</p> : null}
    {mode === 'recurring' && frequency === 'semi_monthly' ? <p>Choose two different calendar days. Days beyond a month’s last day fall on its final day.</p> : null}
    {mode === 'recurring' && frequency === 'annual' ? <AnnualPeriodTiming value={annualPeriodTiming} month={anchor ? Number(anchor) : null} onChange={(value) => { setAnnualPeriodTiming(value); setTouched(true); }} /> : null}
    {mode === 'recurring' && (frequency === 'quarterly' || frequency === 'semi_annual') ? <p>{frequency === 'quarterly' ? 'Calendar quarters end in March, June, September and December.' : 'Calendar half-years end in June and December.'} Choose a different month if the document dates differ. This choice does not determine the covered period.</p> : null}
    {mode === 'recurring' && timingSuggestion ? <SeriesTimingSuggestion
      key={`${frequency}-${timingSuggestion.expectedDay}-${timingSuggestion.graceDays}-${timingSuggestion.periodCount}-${timingSuggestion.observedTo}`}
      suggestion={timingSuggestion}
      onApply={() => {
        setDay(String(timingSuggestion.expectedDay));
        setGrace(String(timingSuggestion.graceDays));
      }}
    /> : null}
    <p>Monitoring starts off. You can review and enable it after saving.</p>
    {error ? <p role="alert">Could not create the schedule: {error}</p> : null}
    <div className="series-settings-actions">
      <Button type="submit" variant="primary" disabled={saving}>Create schedule</Button>
      <Button type="button" disabled={!touched || saving} onClick={discard}>Discard schedule setup</Button>
    </div>
  </form>;
}

type SeriesFormProps = {
  series: DocumentSeries;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onSaved: (series: DocumentSeries) => void;
  onDraftChange?: (dirty: boolean) => void;
};

function GeneralSettings({ series, saving, setSaving, onSaved, onDraftChange }: SeriesFormProps) {
  const [name, setName] = useState(series.name);
  const [kind, setKind] = useState<DocumentKind>(series.kind);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [savedKind, setSavedKind] = useState(false);
  const dirty = name.trim() !== series.name || kind !== series.kind;
  useEffect(() => { onDraftChange?.(dirty); }, [dirty, onDraftChange]);
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !dirty || saving) return;
    setSaving(true);
    setError('');
    try {
      const patch: { name: string; kind?: DocumentKind } = { name: name.trim() };
      const kindChanged = kind !== series.kind;
      if (kindChanged) patch.kind = kind;
      const result = await endpoints.documentSources.updateSeries(series.id, patch) as DocumentSeries;
      setName(result.name);
      setKind(result.kind);
      setSavedKind(kindChanged);
      onSaved(result);
      setSaved(true);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };
  return <form id="series-general" className="series-settings-schedule series-general-settings" onSubmit={(event) => void save(event)}>
    <header><h2>General</h2></header>
    <fieldset disabled={saving}>
      <p>Series name is a label, not a recognition rule. Changing the name or document kind does not rewrite membership, confirmed periods, or existing Paperless titles.</p>
      <div className="series-settings-fields">
        <label>Document kind<select value={kind} onChange={(event) => { setKind(event.target.value as DocumentKind); setError(''); setSaved(false); setSavedKind(false); }}>
          {(['statement', 'tax_document', 'renewal', 'invoice', 'bill', 'record', 'receipt', 'paycheck', 'other'] as DocumentKind[])
            .map((value) => <option key={value} value={value}>{humanize(value)}</option>)}
        </select></label>
        <label>Series name<input required maxLength={200} value={name} aria-describedby="series-settings-name-tip" onChange={(event) => { setName(event.target.value); setError(''); setSaved(false); setSavedKind(false); }} /></label>
      </div>
      <p id="series-settings-name-tip">Try “Credit card” or “Checking · 4821”; the correspondent is shown separately. This is the name used for this series and its schedule settings.</p>
      <p>Correspondent and account relationships are managed separately in the <Link to={`/correspondents-home/${series.source_correspondent_id}`}>correspondent workspace</Link>.</p>
      {error ? <p className="series-settings-error" role="alert">Could not save the series settings: {error} Your edit is still here; try again.</p> : null}
      {saved ? <p role="status">{savedKind ? 'Series document kind and name saved.' : 'Series name saved.'}</p> : null}
      <div className="series-settings-actions">
        <Button type="submit" variant="primary" disabled={!dirty || !name.trim()}>{kind !== series.kind ? 'Save series settings' : 'Save series name'}</Button>
        <Button type="button" disabled={!dirty} onClick={() => { setName(series.name); setKind(series.kind); setError(''); setSaved(false); setSavedKind(false); }}>{kind !== series.kind ? 'Discard changes' : 'Discard name change'}</Button>
      </div>
    </fieldset>
  </form>;
}

function PaymentSettings({ series, documents, saving, setSaving, onSaved, onDraftChange }: SeriesFormProps & { documents: SourceDocument[] }) {
  const [accounts, setAccounts] = useState<ExternalSignal[] | null>(null);
  const [accountError, setAccountError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [paidFrom, setPaidFrom] = useState(series.paid_from_account_id ?? '');
  const [mode, setMode] = useState<'autopay' | 'manual' | 'not_applicable' | ''>(series.expected_payment_mode ?? '');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let active = true;
    setAccounts(null);
    setAccountError('');
    void endpoints.documentSources.externalSignals().then((items) => {
      if (active) setAccounts((items as ExternalSignal[]).filter((item) => item.active && item.kind === 'accountStatementCandidate'));
    }).catch((failure: unknown) => {
      if (active) setAccountError(errorMessage(failure));
    });
    return () => { active = false; };
  }, [attempt]);

  const paymentNotApplicable = mode === 'not_applicable';
  const effectivePaidFrom = paymentNotApplicable ? '' : paidFrom;
  const savedPaidFrom = series.paid_from_account_id ?? '';
  const savedEffectivePaidFrom = series.expected_payment_mode === 'not_applicable' ? '' : savedPaidFrom;
  const dirty = effectivePaidFrom !== savedEffectivePaidFrom || mode !== (series.expected_payment_mode ?? '');
  const needsPaidFromClear = paymentNotApplicable && !!savedPaidFrom;
  useEffect(() => { onDraftChange?.(dirty); }, [dirty, onDraftChange]);
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if ((!dirty && !needsPaidFromClear) || saving) return;
    const patch: { paid_from_account_id?: string | null; expected_payment_mode?: 'autopay' | 'manual' | 'not_applicable' | null } = {};
    if (effectivePaidFrom !== (series.paid_from_account_id ?? '')) patch.paid_from_account_id = effectivePaidFrom || null;
    if (mode !== (series.expected_payment_mode ?? '')) patch.expected_payment_mode = mode || null;
    setSaving(true);
    setError('');
    try {
      const result = await endpoints.documentSources.updateSeries(series.id, patch) as DocumentSeries;
      setPaidFrom(result.paid_from_account_id ?? '');
      onSaved(result);
      setSaved(true);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };
  return (
    <form id="series-payment" className="series-settings-schedule series-payment-settings" onSubmit={(event) => void save(event)}>
      <header><h2>Payment settings</h2></header>
      <p>These settings apply to this series only. Expected payment mode records intent, not proof of payment.</p>
      <p>Paid From is the payment-source account; it is not necessarily the account described by this series.</p>
      <fieldset disabled={saving}>
        <div className="series-settings-fields">
          <label>Expected payment mode
            <select value={mode} onChange={(event) => { setMode(event.target.value as typeof mode); setSaved(false); }}>
              <option value="">Not set</option>
              <option value="autopay">Autopay</option>
              <option value="manual">Manual</option>
              <option value="not_applicable">Not applicable</option>
            </select>
          </label>
          <label>Paid From
            <select value={effectivePaidFrom} disabled={paymentNotApplicable || (!accounts && !accountError)} aria-describedby={paymentNotApplicable ? 'paid-from-not-applicable' : undefined} onChange={(event) => { setPaidFrom(event.target.value); setSaved(false); }}>
              <option value="">{paymentNotApplicable ? 'No payment required' : 'Not set'}</option>
              {paidFrom && !accounts?.some((account) => account.id === paidFrom) ? <option value={paidFrom}>Unavailable account ({paidFrom})</option> : null}
              {accounts?.map((account) => <option key={account.id} value={account.id}>{account.account_name || account.display_hint}{account.account_last_four ? ` · ending ${account.account_last_four}` : ''}{account.institution_name ? ` · ${account.institution_name}` : ''}</option>)}
            </select>
          </label>
        </div>
        {paymentNotApplicable ? <p id="paid-from-not-applicable">No payment required. Saving clears the Paid From account for this series.</p> : null}
        <PaidFromLookup seriesId={series.id} documents={documents} selectedAccountId={effectivePaidFrom} selectableAccountIds={accounts?.map((account) => account.id) ?? []} disabled={paymentNotApplicable} onUse={(accountId) => { setPaidFrom(accountId); setSaved(false); }} />
        <p>Not set means the payment mode is unknown or unrecorded; Not applicable means this series does not require payment.</p>
        <p>Paid From prioritizes matching transactions when account details can be compared; it does not exclude other accounts or confirm a payment.</p>
        {accountError ? <p role="alert">Tyrion accounts could not be loaded: {accountError} <Button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry accounts</Button></p> : accounts && !accounts.length ? <p>No active Tyrion account signals are available.</p> : null}
        {error ? <p className="series-settings-error" role="alert">Could not save payment settings: {error} Your edits are still here.</p> : null}
        {saved ? <p role="status">Payment settings saved.</p> : null}
        <div className="series-settings-actions">
          <Button type="submit" variant="primary" disabled={!dirty && !needsPaidFromClear}>Save payment settings</Button>
          <Button type="button" disabled={!dirty} onClick={() => { setPaidFrom(series.paid_from_account_id ?? ''); setMode(series.expected_payment_mode ?? ''); setError(''); setSaved(false); }}>Discard payment changes</Button>
        </div>
      </fieldset>
    </form>
  );
}

type ScheduleSection = Extract<SettingsSection, 'monitoring' | 'recognition' | 'acquisition' | 'filing'>;

const scheduleSectionKeys: Record<ScheduleSection, (keyof SeriesSchedule)[]> = {
  monitoring: ['status', 'importance', 'monitoring_mode', 'cadence', 'calendar_rule', 'grace_period_days'],
  recognition: ['covered_period_convention', 'fulfillment_rule'],
  acquisition: ['acquisition', 'acquisition_source_id', 'acquisition_notes'],
  filing: ['title_convention'],
};

function ScheduleEditor({ activeSection, series, schedule, documents, onSaved, onDraftChange, documentHistoryLoading, documentHistoryUnavailable }: {
  activeSection: SettingsSection;
  series: DocumentSeries;
  schedule: SeriesSchedule | null;
  documents: SourceDocument[];
  onSaved: (saved: DocumentSeries) => void;
  onDraftChange: (section: ScheduleSection, dirty: boolean) => void;
  documentHistoryLoading: boolean;
  documentHistoryUnavailable: boolean;
}) {
  if (!schedule) return <UnconfiguredScheduleSections
    activeSection={activeSection} series={series} documents={documents} onSaved={onSaved}
    onDraftChange={(dirty) => onDraftChange('monitoring', dirty)} documentHistoryLoading={documentHistoryLoading} documentHistoryUnavailable={documentHistoryUnavailable}
  />;
  return <ExistingScheduleSections activeSection={activeSection} series={series} schedule={schedule}
    documents={documents} onSaved={onSaved} onDraftChange={onDraftChange}
    documentHistoryLoading={documentHistoryLoading} documentHistoryUnavailable={documentHistoryUnavailable} />;
}

function UnconfiguredScheduleSections({ activeSection, series, documents, onSaved, onDraftChange, documentHistoryLoading, documentHistoryUnavailable }: {
  activeSection: SettingsSection;
  series: DocumentSeries;
  documents: SourceDocument[];
  onSaved: (saved: DocumentSeries) => void;
  onDraftChange: (dirty: boolean) => void;
  documentHistoryLoading: boolean;
  documentHistoryUnavailable: boolean;
}) {
  return <>
    <section className="series-settings-panel" id="settings-panel-monitoring" role="tabpanel" aria-labelledby="settings-tab-monitoring" tabIndex={-1} hidden={activeSection !== 'monitoring'}>
      <div className="series-settings-intro" id="series-schedules" tabIndex={-1}>
        <h2>Monitoring and timing</h2>
        <p>Changes apply to this series; document membership and history are not changed. Correspondent lifecycle and expectations can block monitoring independently.</p>
        {documentHistoryLoading ? <p role="status">Loading document history for timing suggestions…</p> : null}
        {documentHistoryUnavailable ? <p className="series-settings-warning">Timing suggestions are unavailable because document history could not be loaded. Existing settings are unaffected.</p> : null}
      </div>
      <section className="series-settings-state">
        <h2>No schedule configured</h2>
        <p>This series has no schedule yet. Configure monitoring without changing its documents.</p>
        <CreateSchedule series={series} documents={documents} onSaved={onSaved} onDraftChange={onDraftChange} />
      </section>
    </section>
    {(['recognition', 'acquisition', 'filing'] as const).map((section) => {
      const label = settingsSections.find((item) => item.id === section)!.label;
      return <section key={section} className="series-settings-panel" id={`settings-panel-${section}`} role="tabpanel"
        aria-labelledby={`settings-tab-${section}`} tabIndex={-1} hidden={activeSection !== section}>
        <section className="series-settings-state"><h2>Schedule required</h2><p>Create a schedule in Monitoring before changing {label.toLowerCase()} settings.</p></section>
      </section>;
    })}
  </>;
}

function ExistingScheduleSections({ activeSection, series, schedule, documents, onSaved, onDraftChange, documentHistoryLoading, documentHistoryUnavailable }: {
  activeSection: SettingsSection;
  series: DocumentSeries;
  schedule: SeriesSchedule;
  documents: SourceDocument[];
  onSaved: (saved: DocumentSeries) => void;
  onDraftChange: (section: ScheduleSection, dirty: boolean) => void;
  documentHistoryLoading: boolean;
  documentHistoryUnavailable: boolean;
}) {
  const [draft, setDraft] = useState(schedule);
  const [baseSchedule, setBaseSchedule] = useState(schedule);
  const [scheduleRevision, setScheduleRevision] = useState(series.schedule_updated_at ?? null);
  const [savingSection, setSavingSection] = useState<ScheduleSection | null>(null);
  const [errors, setErrors] = useState<Partial<Record<ScheduleSection, string>>>({});
  const [savedSection, setSavedSection] = useState<ScheduleSection | null>(null);
  const [recoveryNotice, setRecoveryNotice] = useState('');
  const [annualReset, setAnnualReset] = useState<Awaited<ReturnType<typeof endpoints.documentSources.annualPeriodResetPreview>> | null>(null);

  const changed = useCallback((key: keyof SeriesSchedule) => JSON.stringify(draft[key]) !== JSON.stringify(baseSchedule[key]), [draft, baseSchedule]);
  const changedSection = useCallback((section: ScheduleSection) => scheduleSectionKeys[section].some(changed), [changed]);
  useEffect(() => {
    for (const section of Object.keys(scheduleSectionKeys) as ScheduleSection[]) onDraftChange(section, changedSection(section));
  }, [changedSection, onDraftChange]);

  const update = (patch: Partial<SeriesSchedule>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setAnnualReset(null);
    setSavedSection(null);
    const affected = (Object.keys(scheduleSectionKeys) as ScheduleSection[])
      .filter((section) => scheduleSectionKeys[section].some((key) => key in patch));
    setErrors((current) => Object.fromEntries(Object.entries(current).filter(([section]) => !affected.includes(section as ScheduleSection))));
  };
  const cadence = draft.cadence;
  const memberDates = documentHistoryLoading || documentHistoryUnavailable ? [] : memberDocumentDates(series.document_ids, documents);
  const earliestDate = memberDates[0];
  const latestDate = memberDates.at(-1);
  const timingSuggestion = cadence
    ? suggestSeriesTiming(documents.filter((document) => series.document_ids.includes(document.id)), cadence.frequency)
    : null;
  const timingMateriallyChanged = Boolean(timingSuggestion && cadence && (
    cadence.expected_day == null
    || Math.abs(timingSuggestion.expectedDay - cadence.expected_day) >= 3
    || Math.abs(timingSuggestion.graceDays - draft.grace_period_days) >= 3
  ));
  const rule = draft.fulfillment_rule;
  const calendar = draft.calendar_rule as CalendarRule | null | undefined;
  const annualTitlePeriod = cadence?.frequency === 'annual' || calendar?.rule_type === 'annual_month' || calendar?.rule_type === 'tax_year';
  const specialCalendar = Boolean(calendar && ['annual_month', 'tax_year', 'quarter'].includes(calendar.rule_type));
  const showAnchor = Boolean(cadence && ['quarterly', 'semi_annual', 'annual'].includes(cadence.frequency) && !specialCalendar);
  const removedQuarterRule = baseSchedule.calendar_rule?.rule_type === 'quarter' && !calendar;
  const needsAnchor = Boolean(showAnchor && (cadence?.frequency !== baseSchedule.cadence?.frequency
    || removedQuarterRule || cadence?.annual_period_timing === 'start') && !cadence?.anchor);
  const needsPaySchedule = Boolean(cadence && (
    cadence.frequency === 'semi_monthly' && (!cadence.expected_days || cadence.expected_days.length !== 2
      || cadence.expected_days.some((day) => day < 1 || day > 31) || cadence.expected_days[0] === cadence.expected_days[1])
    || cadence.frequency === 'biweekly' && !cadence.start_date
  ));
  const needsTiming = draft.status === 'confirmed' && (
    (['recurring', 'periodic'].includes(draft.expectation_mode) && !cadence)
    || (draft.expectation_mode === 'one_off' && calendar?.rule_type !== 'one_off')
  );
  const tagBindings = draft.title_convention?.tag_bindings ?? [];
  const tagNames = tagBindings.map((binding) => binding.name);
  const placeholders = titlePlaceholderNames(draft.title_convention?.template ?? '');
  const referencedTags = placeholders.filter(field => field.startsWith('tag_')).map(field => field.slice(4));
  const invalidTagBindings = tagBindings.some((binding) => !/^[a-z][a-z0-9_]{0,31}$/.test(binding.name)
    || !binding.parent.trim())
    || new Set(tagNames).size !== tagNames.length
    || referencedTags.some((name) => !tagNames.includes(name));
  const exampleTooLong = (draft.title_convention?.example?.length ?? 0) > 128;
  const customBindings = draft.title_convention?.custom_field_bindings ?? [];
  const customNames = customBindings.map(binding => binding.name);
  const referencedCustom = placeholders.filter(field => field.startsWith('custom_')).map(field => field.slice(7));
  const invalidCustomBindings = customBindings.some(binding => !/^[a-z][a-z0-9_]{0,31}$/.test(binding.name) || !binding.field_id)
    || new Set(customNames).size !== customNames.length || referencedCustom.some(name => !customNames.includes(name));
  const invalidTitleConvention = Boolean(draft.title_convention && (!draft.title_convention.template.trim() || !draft.title_convention.example?.trim() || exampleTooLong || invalidTagBindings || invalidCustomBindings));
  const updateCalendar = (patch: Partial<CalendarRule>) => {
    if (calendar) update({ calendar_rule: { ...calendar, ...patch } });
  };
  const monitoringOptions = draft.expectation_mode === 'irregular' || draft.expectation_mode === 'not_expected'
    ? ['none'] : draft.expectation_mode === 'one_off'
      ? ['none', 'deadline'] : ['none', 'presence', ...(calendar ? ['deadline'] : [])];

  const save = async (section: ScheduleSection, annualResetRevision?: string) => {
    if (savingSection) return;
    if (section === 'monitoring' && (needsAnchor || needsTiming || needsPaySchedule)) return;
    if (section === 'filing' && invalidTitleConvention) return;
    const patch: Partial<SeriesSchedule> = {};
    for (const key of scheduleSectionKeys[section]) {
      if (changed(key)) Object.assign(patch, { [key]: draft[key] });
    }
    if (!Object.keys(patch).length) return;
    if (!scheduleRevision) {
      setErrors((current) => ({ ...current, [section]: 'The saved schedule revision is unavailable. Reload this series before saving.' }));
      return;
    }
    setSavingSection(section);
    setErrors((current) => ({ ...current, [section]: undefined }));
    setSavedSection(null);
    try {
      const oldCadence = baseSchedule.cadence;
      const newCadence = draft.cadence;
      const oldStart = Boolean(oldCadence?.frequency === 'annual' && oldCadence.annual_period_timing === 'start');
      const newStart = Boolean(newCadence?.frequency === 'annual' && newCadence.annual_period_timing === 'start');
      const changesAnnualPeriods = oldStart !== newStart || (oldStart && newStart
        && JSON.stringify(oldCadence?.anchor) !== JSON.stringify(newCadence?.anchor));
      if (section === 'monitoring' && changesAnnualPeriods && !annualResetRevision) {
        const preview = await endpoints.documentSources.annualPeriodResetPreview(series.id);
        if (preview.blocked || preview.schedule_assignments || preview.legacy_assignments || preview.dismissed_suggestions || preview.period_selections) {
          setAnnualReset(preview);
          return;
        }
      }
      const result = annualResetRevision
        ? await endpoints.documentSources.updateSeriesScheduleGuarded(series.id, scheduleRevision, patch, annualResetRevision)
        : await endpoints.documentSources.updateSeriesScheduleGuarded(series.id, scheduleRevision, patch);
      if (!result.schedule) throw new Error('The saved series has no schedule.');
      const nextDraft = { ...result.schedule };
      for (const key of Object.keys(scheduleSectionKeys).flatMap((item) => scheduleSectionKeys[item as ScheduleSection])) {
        if (!scheduleSectionKeys[section].includes(key) && changed(key)) Object.assign(nextDraft, { [key]: draft[key] });
      }
      setBaseSchedule(result.schedule);
      setDraft(nextDraft);
      setScheduleRevision(result.schedule_updated_at ?? null);
      setAnnualReset(null);
      onSaved(result);
      setSavedSection(section);
    } catch (requestError) {
      if (annualResetRevision) setAnnualReset(null);
      setErrors((current) => ({ ...current, [section]: errorMessage(requestError) }));
    } finally {
      setSavingSection(null);
    }
  };

  const discard = (section: ScheduleSection) => {
    setAnnualReset(null);
    setDraft((current) => {
      const next = { ...current };
      for (const key of scheduleSectionKeys[section]) Object.assign(next, { [key]: baseSchedule[key] });
      return next;
    });
    setErrors((current) => ({ ...current, [section]: undefined }));
    setSavedSection(null);
  };

  const reloadSavedSchedule = async (section: ScheduleSection) => {
    if (savingSection) return;
    setSavingSection(section);
    setRecoveryNotice('');
    try {
      const saved = (await endpoints.documentSources.series() as DocumentSeries[]).find((item) => item.id === series.id);
      if (!saved?.schedule || !saved.schedule_updated_at) throw new Error('The saved schedule is unavailable. Your drafts have not been changed.');
      const next = { ...saved.schedule };
      for (const key of Object.values(scheduleSectionKeys).flat()) {
        if (changed(key)) Object.assign(next, { [key]: draft[key] });
      }
      setBaseSchedule(saved.schedule);
      setDraft(next);
      setScheduleRevision(saved.schedule_updated_at);
      setErrors({});
      setSavedSection(null);
      onSaved(saved);
      setRecoveryNotice('Saved settings reloaded. All unsaved schedule edits were kept; review them against the latest saved settings before saving.');
    } catch (failure) {
      setErrors((current) => ({ ...current, [section]: errorMessage(failure) }));
    } finally {
      setSavingSection(null);
    }
  };
  const recoveryControl = (section: ScheduleSection) => errors[section]
    ? <Button type="button" disabled={savingSection !== null} onClick={() => void reloadSavedSchedule(section)}>Reload saved schedule; keep drafts</Button>
    : null;

  const monitoringError = errors.monitoring;
  const recognitionError = errors.recognition;
  const acquisitionError = errors.acquisition;
  const filingError = errors.filing;
  const monitoringDirty = changedSection('monitoring');
  const recognitionDirty = changedSection('recognition');
  const acquisitionDirty = changedSection('acquisition');
  const filingDirty = changedSection('filing');

  return <>
    {recoveryNotice && Object.keys(scheduleSectionKeys).includes(activeSection) ? <p role="status">{recoveryNotice}</p> : null}
    <section className="series-settings-panel" id="settings-panel-monitoring" role="tabpanel" aria-labelledby="settings-tab-monitoring" tabIndex={-1} hidden={activeSection !== 'monitoring'}>
      <div className="series-settings-intro" id="series-schedules" tabIndex={-1}>
        <h2>Monitoring and timing</h2>
        <p>Changes apply to this series; document membership and history are not changed.</p>
        {documentHistoryLoading ? <p role="status">Loading document history for timing suggestions…</p> : null}
        {documentHistoryUnavailable ? <p className="series-settings-warning">Timing suggestions are unavailable because document history could not be loaded. Existing settings are unaffected.</p> : null}
        {series.schedule_review_required ? <p className="series-settings-warning">Monitoring remains paused until migration review is complete.</p> : null}
      </div>
      <header className="series-settings-schedule-header"><h2>Schedule settings</h2><p>{humanize(baseSchedule.expectation_mode)} · {humanize(baseSchedule.status)}</p></header>
      {series.schedule_review_required ? <p className="series-settings-warning">Needs schedule review. {calendar?.rule_type === 'quarter'
        ? 'This legacy quarter rule is not used to calculate recurring expected dates. Remove it and review the schedule timing below.'
        : 'Choose and save an expected month to confirm this schedule.'}</p> : null}
      <form id="schedule-monitoring" className="series-settings-schedule" onSubmit={(event) => { event.preventDefault(); void save('monitoring'); }}>
        <fieldset disabled={savingSection !== null}>
          <div className="series-settings-fields">
            <label>Schedule status<select value={draft.status} onChange={(event) => update({ status: event.target.value as SeriesSchedule['status'] })}>
              <option value="suggested">Suggested</option><option value="confirmed">Confirmed</option><option value="dismissed">Dismissed</option><option value="retired">Retired</option>
            </select></label>
            <label>Monitoring<select value={draft.monitoring_mode} onChange={(event) => update({ monitoring_mode: event.target.value as DocumentExpectation['monitoring_mode'] })}>
              {monitoringOptions.map((option) => <option key={option} value={option}>{option === 'none' ? 'No monitoring' : option === 'presence' ? 'Track presence' : 'Deadline monitoring'}</option>)}
            </select></label>
            <label>Importance<select value={draft.importance} onChange={(event) => update({ importance: event.target.value as DocumentExpectation['importance'] })}>
              <option value="routine">Routine</option><option value="important">Important</option><option value="critical">Critical</option>
            </select></label>
            <label>Schedule grace period (days)<input type="number" min="0" max="365" required value={draft.grace_period_days} onChange={(event) => update({ grace_period_days: event.target.valueAsNumber })} /></label>
            {cadence ? <>
              <label>Frequency<select value={cadence.frequency} onChange={(event) => {
                const next = { ...cadence, frequency: event.target.value as typeof cadence.frequency };
                delete next.anchor;
                if (next.frequency !== 'annual') delete next.annual_period_timing;
                if (next.frequency === baseSchedule.cadence?.frequency && baseSchedule.cadence.anchor !== undefined) next.anchor = baseSchedule.cadence.anchor;
                if (next.frequency === 'semi_monthly' && !next.expected_days) next.expected_days = [1, 15];
                if (next.frequency !== 'semi_monthly') delete next.expected_days;
                if (next.frequency === 'annual' && next.frequency === baseSchedule.cadence?.frequency
                    && baseSchedule.cadence.annual_period_timing !== undefined) next.annual_period_timing = baseSchedule.cadence.annual_period_timing;
                update({ cadence: next });
              }}>
              <option value="monthly">Monthly</option><option value="semi_monthly" disabled={specialCalendar}>Twice a month</option><option value="biweekly" disabled={specialCalendar}>Every 2 weeks</option><option value="quarterly" disabled={specialCalendar && baseSchedule.cadence?.frequency !== 'quarterly'}>Quarterly</option><option value="semi_annual" disabled={specialCalendar && baseSchedule.cadence?.frequency !== 'semi_annual'}>Every 6 months</option><option value="annual" disabled={specialCalendar && baseSchedule.cadence?.frequency !== 'annual'}>Annual</option>
              </select></label>
            {!['semi_monthly', 'biweekly'].includes(cadence.frequency) ? <label>Expected near day<input type="number" min="1" max="31" value={cadence.expected_day ?? ''} onChange={(event) => update({ cadence: { ...cadence, expected_day: event.target.value === '' ? null : event.target.valueAsNumber } })} /></label> : null}
            {cadence.frequency === 'semi_monthly' ? cadence.expected_days?.map((day, index) => <label key={index}>Expected payday {index + 1}<input type="number" min="1" max="31" value={day} onChange={(event) => update({
              cadence: { ...cadence, expected_days: cadence.expected_days?.map((current, dayIndex) => dayIndex === index ? event.target.valueAsNumber : current) as [number, number] },
            })} /></label>) : null}
            <div className="series-settings-date-field">
              <label>{cadence.frequency === 'biweekly' ? 'First expected payday' : 'Series start date'}<input type="date" max={cadence.end_date ?? undefined} value={cadence.start_date ?? ''} onChange={(event) => update({ cadence: { ...cadence, start_date: event.target.value || null } })} /></label>
              {earliestDate ? <div className="series-settings-date-suggestion">Suggested: <button type="button" onClick={() => update({ cadence: { ...cadence, start_date: earliestDate } })}>Earliest document · {earliestDate}</button></div> : null}
            </div>
            <div className="series-settings-date-field">
              <label>Series end date<input type="date" min={cadence.start_date ?? undefined} value={cadence.end_date ?? ''} onChange={(event) => update({ cadence: { ...cadence, end_date: event.target.value || null } })} /></label>
              {latestDate ? <div className="series-settings-date-suggestion">Suggested: <button type="button" onClick={() => update({ cadence: { ...cadence, end_date: latestDate } })}>Latest document · {latestDate}</button></div> : null}
            </div>
              {showAnchor ? <label>One expected month<select value={cadence.anchor?.month ?? ''} onChange={(event) => update({
                cadence: { ...cadence, anchor: event.target.value ? { version: 1, month: Number(event.target.value) } : null },
              })}>
                <option value="" disabled={Boolean(baseSchedule.cadence?.frequency === cadence.frequency && baseSchedule.cadence.anchor)}>Not confirmed</option>
                {CALENDAR_MONTHS.map((month, index) => <option key={month} value={index + 1}>{month}</option>)}
              </select></label> : null}
            </> : null}
            {calendar?.rule_type === 'one_off' ? <>
              <label>Availability window starts<input type="date" required max={calendar.due_end ?? undefined} value={calendar.due_start ?? ''} onChange={(event) => update({ calendar_rule: { ...calendar, due_start: event.target.value || null } })} /></label>
              <label>Availability window ends<input type="date" required min={calendar.due_start ?? undefined} value={calendar.due_end ?? ''} onChange={(event) => update({ calendar_rule: { ...calendar, due_end: event.target.value || null } })} /></label>
            </> : null}
            {calendar && (calendar.rule_type === 'annual_month' || calendar.rule_type === 'tax_year') ? (
              <label>Expected month<input type="number" min="1" max="12" required value={calendar.expected_month ?? ''} onChange={(event) => updateCalendar({ expected_month: event.target.valueAsNumber })} /></label>
            ) : null}
            {calendar?.rule_type === 'quarter' ? (
              <label>Expected quarter<input type="number" min="1" max="4" required value={calendar.expected_quarter ?? ''} onChange={(event) => updateCalendar({ expected_quarter: event.target.valueAsNumber })} /></label>
            ) : null}
            {calendar?.rule_type === 'tax_year' ? (
              <label>Tax year offset<input type="number" min="-10" max="10" required value={calendar.tax_year_offset ?? ''} onChange={(event) => updateCalendar({ tax_year_offset: event.target.valueAsNumber })} /></label>
            ) : null}
          </div>
          {cadence && earliestDate ? <p>These are document dates, not confirmed series boundaries. The latest document does not necessarily mean the series has ended.{memberDates.length < series.document_ids.length ? ' Some member dates are unavailable; suggestions use available dates only.' : ''}{cadence.frequency === 'biweekly' ? ' The first expected payday also anchors the two-week schedule.' : ''}</p> : null}
          {timingMateriallyChanged && timingSuggestion && cadence ? <SeriesTimingSuggestion
            key={`${cadence.frequency}-${timingSuggestion.expectedDay}-${timingSuggestion.graceDays}-${timingSuggestion.periodCount}-${timingSuggestion.observedTo}`}
            suggestion={timingSuggestion}
            applyNote="Applying sets cadence grace to 0 and copies the suggested extra days into schedule grace."
            onApply={() => update({
              cadence: { ...cadence, expected_day: timingSuggestion.expectedDay, grace_period_days: 0 },
              grace_period_days: timingSuggestion.graceDays,
            })}
          /> : null}
          {cadence ? <p>Only recurring occurrences whose expected window starts on or after the start date and on or before the end date are evaluated.</p> : null}
          {draft.status === 'confirmed' && baseSchedule.status !== 'confirmed' ? <p>
            Confirming this schedule can resume its configured monitoring when the correspondent is eligible. Migration review must also be completed if required.
          </p> : null}
          {!cadence && ['recurring', 'periodic'].includes(draft.expectation_mode) ? <p>
            Add a cadence before confirming this schedule.{' '}
            <Button type="button" onClick={() => update({ cadence: { frequency: 'monthly', expected_day: null, availability_delay_days: 0, grace_period_days: 0 } })}>Add cadence</Button>
          </p> : null}
          {!calendar && draft.expectation_mode === 'one_off' ? <p>
            Add an availability window before confirming this schedule.{' '}
            <Button type="button" onClick={() => update({ calendar_rule: { rule_type: 'one_off', occurrence_id: `${series.id}-one-off`, due_start: '', due_end: '', occurrence_status: 'pending' } })}>Add availability window</Button>
          </p> : null}
          {calendar?.rule_type === 'quarter' ? <p>
            Removing the legacy quarter rule changes the stored policy. Review the frequency and expected month before saving.{' '}
            <Button type="button" onClick={() => update({ calendar_rule: null })}>Remove legacy quarter rule</Button>
          </p> : null}
          {needsAnchor && removedQuarterRule ? <p>Choose an expected month before saving.</p> : null}
          {needsPaySchedule ? <p>Choose two different expected pay days or a first payday before saving this schedule.</p> : null}
          {cadence?.frequency === 'semi_monthly' ? <p>Expected days beyond a month’s last day fall on its final day.</p> : null}
          {showAnchor && cadence ? <p>Choose a month when documents are expected, often the month on the document date, not a payment due date. {cadence.anchor ? `Expected months: ${recurringExpectedMonths(cadence.frequency, cadence.anchor.month)}.` : ''} {cadence.frequency === 'quarterly' ? quarterlyTimingExample(cadence.anchor?.month ?? 0, cadence.expected_day, cadence.availability_delay_days) : null} OWL compares document dates with this window and uses it for monitoring. Schedule grace delays the alert; it does not extend the window. Unconfirmed legacy schedules retain their existing timing until you choose and save a month.</p> : null}
          {showAnchor && cadence?.frequency === 'annual' ? <><AnnualPeriodTiming value={cadence.annual_period_timing ?? 'after'} month={cadence.anchor?.month ?? null} onChange={(value) => update({ cadence: { ...cadence, annual_period_timing: value } })} />
            <p>Changing this setting or a subscription's expected month may require clearing period assignments and dismissed suggestions after review.</p></> : null}
          {showAnchor && (cadence?.frequency === 'quarterly' || cadence?.frequency === 'semi_annual') ? <p>{cadence.frequency === 'quarterly' ? 'Calendar quarters end in March, June, September and December.' : 'Calendar half-years end in June and December.'} Choose a different month if the document dates differ. This choice does not determine the covered period.</p> : null}
          {cadence && cadence.grace_period_days > 0 ? <p>
            The stored cadence grace is {cadence.grace_period_days} days; the schedule grace is {draft.grace_period_days} days.
            {calendar && ['one_off', 'annual_month', 'tax_year'].includes(calendar.rule_type)
              ? ' This calendar rule sets the availability window instead of using cadence grace; schedule grace is added after that window.'
              : ' Coverage adds cadence grace to the availability window, then adds schedule grace before marking an occurrence missing.'}
            {' '}Cadence grace is preserved when you edit this schedule.
          </p> : null}
          {monitoringError ? <p className="series-settings-error" role="alert">Could not save monitoring settings: {monitoringError} Your edits are still here.</p> : null}
          {annualReset ? <div className="series-settings-warning" role="alert">
            <p>Changing annual timing will clear {annualReset.schedule_assignments} schedule {annualReset.schedule_assignments === 1 ? 'assignment' : 'assignments'}, {annualReset.legacy_assignments} legacy period {annualReset.legacy_assignments === 1 ? 'assignment' : 'assignments'}, {annualReset.period_selections} primary {annualReset.period_selections === 1 ? 'selection' : 'selections'}, and {annualReset.dismissed_suggestions} dismissed {annualReset.dismissed_suggestions === 1 ? 'suggestion' : 'suggestions'}. Documents stay in the series and must be assigned again. A document can appear in both assignment counts.</p>
            {annualReset.blocked ? <p>Resolve skipped periods, grace extensions, pending recognition, or standalone attachments before changing annual timing.</p>
              : <Button type="button" onClick={() => void save('monitoring', annualReset.revision)}>Clear assignments and save schedule</Button>}
            {' '}<Button type="button" onClick={() => setAnnualReset(null)}>Cancel</Button>
          </div> : null}
          {recoveryControl('monitoring')}
          {savedSection === 'monitoring' ? <p role="status">Schedule saved.</p> : null}
          <div className="series-settings-actions">
            <Button type="submit" variant="primary" disabled={Boolean(annualReset) || !monitoringDirty || savingSection !== null || needsAnchor || needsTiming || needsPaySchedule}>Save this schedule</Button>
            <Button type="button" disabled={!monitoringDirty || savingSection !== null} onClick={() => discard('monitoring')}>Discard changes</Button>
          </div>
        </fieldset>
      </form>
      <details className="series-settings-record">
        <summary>Review complete saved schedule policy</summary>
        <p>Additional policy and evidence are shown as stored and are not changed unless edited above.</p>
        <pre>{JSON.stringify(baseSchedule, null, 2)}</pre>
      </details>
    </section>

    <section className="series-settings-panel" id="settings-panel-recognition" role="tabpanel" aria-labelledby="settings-tab-recognition" tabIndex={-1} hidden={activeSection !== 'recognition'}>
      <form id="schedule-recognition" className="series-settings-schedule" onSubmit={(event) => { event.preventDefault(); void save('recognition'); }}>
        <header><h2>Recognition and covered period</h2></header>
        <fieldset disabled={savingSection !== null}>
          {cadence?.frequency === 'monthly' || draft.covered_period_convention ? <><div className="series-settings-fields">
            <CoveredPeriodConventionSelect value={draft.covered_period_convention ?? ''} onChange={(value) => update({ covered_period_convention: value })} />
          </div>
          <p>This optional choice applies only to a separately entered covered date range, not the document date. For a monthly schedule, January 12–February 11 can be labeled January by its start or February by its end. It does not affect annual periods. Suggestions never confirm a match.</p></> : null}
          <p>Period confirmation checks this schedule’s recognition requirements. Known tag or document-type conflicts need an explicit override. A document must already belong to this series before its period can be confirmed, regardless of the series matching setting.</p>
          {rule ? <div className="series-settings-checks">
            <label><input type="checkbox" checked={rule.match_series} onChange={(event) => update({ fulfillment_rule: { ...rule, match_series: event.target.checked } })} /> Record series recognition requirement</label>
            <label><input type="checkbox" checked={rule.match_kind} onChange={(event) => update({ fulfillment_rule: { ...rule, match_kind: event.target.checked } })} /> Require matching document kind</label>
            <label><input type="checkbox" checked={rule.match_calendar_period} onChange={(event) => update({ fulfillment_rule: { ...rule, match_calendar_period: event.target.checked } })} /> Require matching covered period</label>
          </div> : <p>No recognition rule is recorded.</p>}
          {rule && (rule.match_kind || rule.match_calendar_period) ? <p>OWL cannot currently verify {rule.match_kind && rule.match_calendar_period ? 'document kind or covered period' : rule.match_kind ? 'document kind' : 'covered period'} from authoritative metadata. Proposed period matches remain unverified and open for review, not fulfilled or missing, unless you explicitly confirm receipt.</p> : null}
          <p>Other recognition and filing rules remain unchanged. Saving does not rewrite Paperless documents.</p>
          {recognitionError ? <p className="series-settings-error" role="alert">Could not save recognition settings: {recognitionError} Your edits are still here.</p> : null}
          {recoveryControl('recognition')}
          {savedSection === 'recognition' ? <p role="status">Schedule saved.</p> : null}
          <div className="series-settings-actions">
            <Button type="submit" variant="primary" disabled={!recognitionDirty || savingSection !== null}>Save this schedule</Button>
            <Button type="button" disabled={!recognitionDirty || savingSection !== null} onClick={() => discard('recognition')}>Discard changes</Button>
          </div>
        </fieldset>
      </form>
    </section>

    <section className="series-settings-panel" id="settings-panel-acquisition" role="tabpanel" aria-labelledby="settings-tab-acquisition" tabIndex={-1} hidden={activeSection !== 'acquisition'}>
      <header className="series-settings-schedule-header"><h2>Acquisition and retrieval</h2><p>These details apply only to this series.</p></header>
      <form id="schedule-acquisition" className="series-settings-schedule" onSubmit={(event) => { event.preventDefault(); void save('acquisition'); }}>
        <fieldset disabled={savingSection !== null}>
          <div className="series-settings-fields">
            <SeriesAcquisitionFields acquisition={draft.acquisition ?? null} notes={draft.acquisition_notes ?? ''} onChange={(acquisition, notes) => update({
              acquisition, acquisition_source_id: acquisition === (draft.acquisition ?? null) ? draft.acquisition_source_id : null, acquisition_notes: notes || null,
            })} />
          </div>
          {draft.acquisition_source_id && !draft.acquisition ? <p role="alert">The previous acquisition source is unavailable. Choose a method to replace it.</p> : null}
          {acquisitionError ? <p className="series-settings-error" role="alert">Could not save acquisition settings: {acquisitionError} Your edits are still here.</p> : null}
          {recoveryControl('acquisition')}
          {savedSection === 'acquisition' ? <p role="status">Schedule saved.</p> : null}
          <div className="series-settings-actions">
            <Button type="submit" variant="primary" disabled={!changedSection('acquisition') || savingSection !== null}>Save this schedule</Button>
            <Button type="button" disabled={!acquisitionDirty || savingSection !== null} onClick={() => discard('acquisition')}>Discard changes</Button>
          </div>
        </fieldset>
      </form>
    </section>

    <section className="series-settings-panel" id="settings-panel-filing" role="tabpanel" aria-labelledby="settings-tab-filing" tabIndex={-1} hidden={activeSection !== 'filing'}>
      <form id="schedule-filing" className="series-settings-schedule" onSubmit={(event) => { event.preventDefault(); void save('filing'); }}>
        <header><h2>Naming and filing</h2></header>
        <fieldset disabled={savingSection !== null}>
          {draft.title_convention ? <>
            <div className="series-settings-fields">
              <label>Paperless title convention<input required maxLength={256} value={draft.title_convention.template} onChange={(event) => update({ title_convention: { ...draft.title_convention!, template: event.target.value, example: seriesTitleExample(event.target.value, series.name, series.kind, undefined, annualTitlePeriod) } })} /></label>
              <label>Example title<input required maxLength={128} value={draft.title_convention.example ?? ''} onChange={(event) => update({ title_convention: { ...draft.title_convention!, example: event.target.value } })} /></label>
              <label>Date basis<select value={draft.title_convention.date_basis} onChange={(event) => update({ title_convention: { ...draft.title_convention!, date_basis: event.target.value } })}>
                <option value="period">Covered period</option><option value="document_date">Document date</option>
              </select></label>
            </div>
            {exampleTooLong ? <p role="alert">The example title exceeds 128 characters. Shorten the convention or edit the example.</p> : null}
            <details className="series-settings-title-fields">
              <summary>Available placeholders</summary>
              <SeriesTitlePlaceholderFields tagBindings={tagBindings} />
              <p>Missing or ambiguous values require review.</p>
            </details>
            <details className="series-settings-title-fields">
              <summary>Tag-derived placeholders</summary>
              <p>Use a tag that has a Paperless parent, such as a <code>W-2</code> tag under <code>Tax Form</code>. Exactly one matching assigned tag is required. Names may appear in titles, downloads, and storage paths.</p>
              {tagBindings.map((binding, bindingIndex) => <fieldset key={bindingIndex} className="series-settings-fields">
                <legend>Tag placeholder {bindingIndex + 1}</legend>
                <label>Name<input value={binding.name} maxLength={32} placeholder="form" onChange={(event) => update({ title_convention: { ...draft.title_convention!, tag_bindings: tagBindings.map((item, i) => i === bindingIndex ? { ...item, name: event.target.value } : item) } })} /></label>
                <div className="series-settings-tag-field"><label htmlFor={`series-tag-parent-${bindingIndex}`}>Parent tag</label><TagSelect inputId={`series-tag-parent-${bindingIndex}`} valueKey="name" emptyLabel="Choose a parent tag" value={binding.parent} onChange={(parent) => update({ title_convention: { ...draft.title_convention!, tag_bindings: tagBindings.map((item, i) => i === bindingIndex ? { ...item, parent } : item) } })} /></div>
                <label>Insert<select value={binding.mode} onChange={(event) => update({ title_convention: { ...draft.title_convention!, tag_bindings: tagBindings.map((item, i) => i === bindingIndex ? { ...item, mode: event.target.value as 'leaf' | 'full_path' } : item) } })}>
                  <option value="leaf">Leaf name (W-2)</option><option value="full_path">Full path (Tax Form: W-2)</option>
                </select></label>
                <Button type="button" onClick={() => update({ title_convention: { ...draft.title_convention!, tag_bindings: tagBindings.filter((_, i) => i !== bindingIndex) } })}>Remove tag placeholder {bindingIndex + 1}</Button>
              </fieldset>)}
              <Button type="button" disabled={tagBindings.length >= 4} onClick={() => update({ title_convention: { ...draft.title_convention!, tag_bindings: [...tagBindings, { name: '', parent: '', mode: 'leaf' }] } })}>Add tag placeholder</Button>
              {invalidTagBindings ? <p role="alert">Use unique lowercase names starting with a letter, choose a parent for each, and configure every tag placeholder used in the title.</p> : null}
            </details>
            <details className="series-settings-title-fields">
              <summary>Custom field placeholders</summary>
              <TitleCustomFieldBindings bindings={customBindings} onChange={custom_field_bindings => update({ title_convention: { ...draft.title_convention!, custom_field_bindings } })} />
              {invalidCustomBindings ? <p role="alert">Use unique lowercase names, select a field for each, and configure every custom placeholder used in the title.</p> : null}
            </details>
            <p>The example updates when the template changes and can be edited. It is descriptive; the template determines the proposed title. Saving does not rewrite Paperless documents.</p>
            <label>When a document joins this series
              <select value={draft.title_convention.on_add ?? 'review'} onChange={(event) => {
                const value = event.target.value;
                if (value === 'review' || value === 'automatic') update({ title_convention: { ...draft.title_convention!, on_add: value } });
              }}>
                <option value="review">Ask me to review the title</option><option value="automatic">Automatically rename when evidence is complete</option>
              </select>
            </label>
            <p>Automatic naming only runs after membership is confirmed, requires Paperless writes and a single unambiguous convention, and never changes accepted variations. Missing evidence and failures remain for review.</p>
            <label><input type="checkbox" checked={draft.title_convention.queue_enabled ?? true} onChange={(event) => update({ title_convention: { ...draft.title_convention!, queue_enabled: event.target.checked } })} /> Show title findings in Needs Review</label>
            <Button type="button" onClick={() => update({ title_convention: null })}>Remove title convention</Button>
          </> : <><p>No title convention is recorded.</p>
            <Button type="button" onClick={() => update({ title_convention: { template: DEFAULT_SERIES_TITLE_TEMPLATE, date_basis: 'period', example: seriesTitleExample(DEFAULT_SERIES_TITLE_TEMPLATE, series.name, series.kind, undefined, annualTitlePeriod) } })}>Add title convention</Button></>}
          <p><Link to={`/coverage/series/${encodeURIComponent(series.id)}?titleReview=1`}>Review proposed document titles</Link></p>
          {filingError ? <p className="series-settings-error" role="alert">Could not save naming and filing settings: {filingError} Your edits are still here.</p> : null}
          {recoveryControl('filing')}
          {savedSection === 'filing' ? <p role="status">Schedule saved.</p> : null}
          <div className="series-settings-actions">
            <Button type="submit" variant="primary" disabled={!filingDirty || savingSection !== null || invalidTitleConvention}>Save this schedule</Button>
            <Button type="button" disabled={!filingDirty || savingSection !== null} onClick={() => discard('filing')}>Discard changes</Button>
          </div>
        </fieldset>
      </form>
    </section>
  </>;
}
