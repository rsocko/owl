import { ArrowLeft } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Button } from '../components/ui';
import CoveredPeriodConventionSelect from '../components/CoveredPeriodConventionSelect';
import { endpoints } from '../lib/api';
import { schedulePolicyTarget } from '../lib/routeTargets';
import { CALENDAR_MONTHS, humanize, type AcquisitionSource, type DocumentExpectation, type DocumentSeries, type ExternalSignal } from '../lib/documentSources';
import './SeriesSettings.css';

type SettingsData = {
  series: DocumentSeries;
  expectations: DocumentExpectation[];
  acquisitionSources: AcquisitionSource[];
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
  const [data, setData] = useState<SettingsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [seriesSaving, setSeriesSaving] = useState(false);

  useEffect(() => {
    let active = true;
    setData(null);
    setLoading(true);
    setError(null);
    const load = async () => {
      try {
        const allSeries = await endpoints.documentSources.series() as DocumentSeries[];
        const series = allSeries.find((item) => item.id === seriesId);
        if (!series) throw new Error('This series could not be found. Return to Document Coverage or retry.');
        const [expectations, acquisitionSources] = await Promise.all([
          endpoints.documentSources.expectations(series.source_correspondent_id) as Promise<DocumentExpectation[]>,
          endpoints.documentSources.acquisitionSources() as Promise<AcquisitionSource[]>,
        ]);
        if (active) setData({
          series,
          expectations: expectations.filter((item) => item.source_correspondent_id === series.source_correspondent_id && item.series_id === series.id),
          acquisitionSources,
        });
      } catch (requestError) {
        if (active) setError(errorMessage(requestError));
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return () => { active = false; };
  }, [seriesId, attempt]);

  const updateSaved = useCallback((saved: DocumentExpectation) => {
    setData((current) => current && {
      ...current,
      expectations: current.expectations.map((item) => item.id === saved.id ? saved : item),
    });
  }, []);

  const back = `/coverage/series/${encodeURIComponent(seriesId)}`;
  return (
    <main className="series-settings">
      <Link className="series-settings-back" to={back}><ArrowLeft aria-hidden="true" /> Back to series</Link>
      {loading ? <p role="status">Loading series settings…</p> : error ? (
        <section className="series-settings-state" role="alert">
          <h1>Could not load series settings</h1><p>{error}</p>
          <Button onClick={() => setAttempt((value) => value + 1)}>Retry</Button>
          {' '}<Link to="/coverage">Document Coverage</Link>
        </section>
      ) : data ? (
        <>
          <header className="series-settings-header">
            <h1>{data.series.name}</h1>
            <p>{humanize(data.series.kind)} series · Settings</p>
          </header>
          <div className="series-settings-layout">
            <nav className="series-settings-nav" aria-label="Series settings sections">
              <button type="button" onClick={() => document.getElementById('series-general')?.scrollIntoView?.()}>General</button>
              <button type="button" onClick={() => document.getElementById('series-payment')?.scrollIntoView?.()}>Payment</button>
              {data.expectations.length === 0 ? <button type="button" onClick={() => document.getElementById('series-schedules')?.scrollIntoView?.()}>Monitoring</button> : data.expectations.map((expectation, index) => (
                <div key={expectation.id}>
                  {data.expectations.length > 1 ? <p>{expectation.name}</p> : null}
                  {['Monitoring', 'Recognition', 'Acquisition', 'Filing'].map((section) => (
                    <button key={section} type="button" aria-label={data.expectations.length > 1 ? `${expectation.name}: ${section}` : section} onClick={() => document.getElementById(`schedule-${index}-${section.toLowerCase()}`)?.scrollIntoView?.()}>{section}</button>
                  ))}
                </div>
              ))}
            </nav>
            <div className="series-settings-content">
              <GeneralSettings series={data.series} saving={seriesSaving} setSaving={setSeriesSaving} onSaved={(series) => setData((current) => current && { ...current, series })} />
              <PaymentSettings series={data.series} saving={seriesSaving} setSaving={setSeriesSaving} onSaved={(series) => setData((current) => current && { ...current, series })} />
              <div className="series-settings-intro" id="series-schedules">
                <h2>Monitoring and recognition</h2>
                <p>Changes apply only to the schedule you save; document membership and history are not changed.</p>
              </div>
              {data.expectations.length === 0 ? (
                <section className="series-settings-state">
                  <h2>No schedules configured</h2>
                  <p>This series has no schedule yet. You can configure monitoring without changing its documents.</p>
                  <Link to={schedulePolicyTarget(data.series.source_correspondent_id, `?series=${encodeURIComponent(data.series.id)}`)}>Configure a schedule</Link>
                </section>
              ) : (
                <div className="series-settings-list">
                  {data.expectations.map((expectation, index) => (
                    <ScheduleEditor key={expectation.id} index={index} expectation={expectation} acquisitionSources={data.acquisitionSources} onSaved={updateSaved} />
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      ) : null}
    </main>
  );
}

type SeriesFormProps = {
  series: DocumentSeries;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onSaved: (series: DocumentSeries) => void;
};

function GeneralSettings({ series, saving, setSaving, onSaved }: SeriesFormProps) {
  const [name, setName] = useState(series.name);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const dirty = name.trim() !== series.name;
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim() || !dirty || saving) return;
    setSaving(true);
    setError('');
    try {
      const result = await endpoints.documentSources.updateSeries(series.id, { name: name.trim() }) as DocumentSeries;
      setName(result.name);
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
      <div className="series-settings-fields">
        <label>Series name<input required maxLength={200} value={name} aria-describedby="series-settings-name-tip" onChange={(event) => { setName(event.target.value); setError(''); setSaved(false); }} /></label>
      </div>
      <p id="series-settings-name-tip">Try “Credit card” or “Checking · 4821”; the correspondent is shown separately. Renaming does not change schedule names.</p>
      {error ? <p className="series-settings-error" role="alert">Could not rename the series: {error} Your edit is still here; try again.</p> : null}
      {saved ? <p role="status">Series name saved.</p> : null}
      <div className="series-settings-actions">
        <Button type="submit" variant="primary" disabled={!dirty || !name.trim()}>Save series name</Button>
        <Button type="button" disabled={!dirty} onClick={() => { setName(series.name); setError(''); setSaved(false); }}>Discard name change</Button>
      </div>
    </fieldset>
  </form>;
}

function PaymentSettings({ series, saving, setSaving, onSaved }: SeriesFormProps) {
  const [accounts, setAccounts] = useState<ExternalSignal[] | null>(null);
  const [accountError, setAccountError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [paidFrom, setPaidFrom] = useState(series.paid_from_account_id ?? '');
  const [mode, setMode] = useState<'autopay' | 'manual' | ''>(series.expected_payment_mode ?? '');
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

  const dirty = paidFrom !== (series.paid_from_account_id ?? '') || mode !== (series.expected_payment_mode ?? '');
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!dirty || saving) return;
    const patch: { paid_from_account_id?: string | null; expected_payment_mode?: 'autopay' | 'manual' | null } = {};
    if (paidFrom !== (series.paid_from_account_id ?? '')) patch.paid_from_account_id = paidFrom || null;
    if (mode !== (series.expected_payment_mode ?? '')) patch.expected_payment_mode = mode || null;
    setSaving(true);
    setError('');
    try {
      const result = await endpoints.documentSources.updateSeries(series.id, patch) as DocumentSeries;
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
      <fieldset disabled={saving}>
        <div className="series-settings-fields">
          <label>Paid From
            <select value={paidFrom} disabled={!accounts && !accountError} onChange={(event) => { setPaidFrom(event.target.value); setSaved(false); }}>
              <option value="">Not set</option>
              {paidFrom && !accounts?.some((account) => account.id === paidFrom) ? <option value={paidFrom}>Unavailable account ({paidFrom})</option> : null}
              {accounts?.map((account) => <option key={account.id} value={account.id}>{account.account_name || account.display_hint}{account.account_last_four ? ` · ending ${account.account_last_four}` : ''}{account.institution_name ? ` · ${account.institution_name}` : ''}</option>)}
            </select>
          </label>
          <label>Expected payment mode
            <select value={mode} onChange={(event) => { setMode(event.target.value as typeof mode); setSaved(false); }}>
              <option value="">Not set</option><option value="autopay">Autopay</option><option value="manual">Manual</option>
            </select>
          </label>
        </div>
        <p>Paid From prioritizes matching transactions when account details can be compared; it does not exclude other accounts or confirm a payment.</p>
        {accountError ? <p role="alert">Tyrion accounts could not be loaded: {accountError} <Button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry accounts</Button></p> : accounts && !accounts.length ? <p>No active Tyrion account signals are available.</p> : null}
        {error ? <p className="series-settings-error" role="alert">Could not save payment settings: {error} Your edits are still here.</p> : null}
        {saved ? <p role="status">Payment settings saved.</p> : null}
        <div className="series-settings-actions">
          <Button type="submit" variant="primary" disabled={!dirty}>Save payment settings</Button>
          <Button type="button" disabled={!dirty} onClick={() => { setPaidFrom(series.paid_from_account_id ?? ''); setMode(series.expected_payment_mode ?? ''); setError(''); setSaved(false); }}>Discard payment changes</Button>
        </div>
      </fieldset>
    </form>
  );
}

function ScheduleEditor({ expectation, index, acquisitionSources, onSaved }: {
  expectation: DocumentExpectation;
  index: number;
  acquisitionSources: AcquisitionSource[];
  onSaved: (saved: DocumentExpectation) => void;
}) {
  const [draft, setDraft] = useState(expectation);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const changed = (key: keyof DocumentExpectation) => JSON.stringify(draft[key]) !== JSON.stringify(expectation[key]);
  const editableKeys: (keyof DocumentExpectation)[] = [
    'name', 'importance', 'monitoring_mode', 'cadence', 'calendar_rule', 'grace_period_days', 'covered_period_convention',
    'fulfillment_rule', 'title_convention', 'acquisition_source_id', 'acquisition_notes',
  ];
  const dirty = editableKeys.some(changed);
  const update = (patch: Partial<DocumentExpectation>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setSaved(false);
    setError(null);
  };
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (needsAnchor) return;
    const patch: Partial<DocumentExpectation> = {};
    for (const key of editableKeys) {
      if (changed(key)) Object.assign(patch, { [key]: draft[key] });
    }
    if (!Object.keys(patch).length) return;
    setSaving(true);
    setError(null);
    try {
      const result = await endpoints.documentSources.updateExpectation(expectation.id, patch) as DocumentExpectation;
      setDraft(result);
      onSaved(result);
      setSaved(true);
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setSaving(false);
    }
  };
  const cadence = draft.cadence;
  const rule = draft.fulfillment_rule;
  const calendar = draft.calendar_rule as CalendarRule | null | undefined;
  const specialCalendar = Boolean(calendar && ['annual_month', 'tax_year', 'quarter'].includes(calendar.rule_type));
  const showAnchor = Boolean(cadence && cadence.frequency !== 'monthly' && !specialCalendar);
  const needsAnchor = Boolean(showAnchor && cadence?.frequency !== expectation.cadence?.frequency && !cadence?.anchor);
  const tagBindings = draft.title_convention?.tag_bindings ?? [];
  const tagNames = tagBindings.map((binding) => binding.name);
  const referencedTags = [...(draft.title_convention?.template.matchAll(/\{tag_([a-z][a-z0-9_]{0,31})\}/g) ?? [])].map((match) => match[1]);
  const invalidTagBindings = tagBindings.some((binding) => !/^[a-z][a-z0-9_]{0,31}$/.test(binding.name)
    || !binding.parent.split(/::|:|\/|>|›/).some((part) => part.trim()))
    || new Set(tagNames).size !== tagNames.length
    || referencedTags.some((name) => !tagNames.includes(name));
  const invalidTitleConvention = Boolean(draft.title_convention && (!draft.title_convention.template.trim() || !draft.title_convention.example?.trim() || invalidTagBindings));
  const updateCalendar = (patch: Partial<CalendarRule>) => {
    if (calendar) update({ calendar_rule: { ...calendar, ...patch } });
  };
  const monitoringOptions = draft.expectation_mode === 'irregular' || draft.expectation_mode === 'not_expected'
    ? ['none'] : draft.expectation_mode === 'one_off'
      ? ['none', 'deadline'] : ['none', 'presence', ...(calendar ? ['deadline'] : [])];

  return (
    <form className="series-settings-schedule" onSubmit={(event) => void save(event)}>
      <header>
        <div><h2>{expectation.name}</h2><p>{humanize(expectation.expectation_mode)} · {humanize(expectation.status)} · ID: {expectation.id}</p></div>
      </header>
      {expectation.schedule_review_required ? <p className="series-settings-warning">Needs schedule review. {calendar?.rule_type === 'quarter'
        ? 'This legacy quarter rule needs review in the full policy editor; its quarter is not used to calculate recurring due dates.'
        : 'Choose and save the first due month to confirm this schedule.'}</p> : null}
      <fieldset disabled={saving}>
        <section id={`schedule-${index}-monitoring`}>
          <h3>Monitoring</h3>
          <div className="series-settings-fields">
            <label>Schedule name<input required maxLength={200} value={draft.name} onChange={(event) => update({ name: event.target.value })} /></label>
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
                if (next.frequency === expectation.cadence?.frequency && expectation.cadence.anchor !== undefined) {
                  next.anchor = expectation.cadence.anchor;
                }
                update({ cadence: next });
              }}>
                <option value="monthly">Monthly</option><option value="quarterly" disabled={specialCalendar && expectation.cadence?.frequency !== 'quarterly'}>Quarterly</option><option value="annual" disabled={specialCalendar && expectation.cadence?.frequency !== 'annual'}>Annual</option>
              </select></label>
              <label>Expected near day<input type="number" min="1" max="31" value={cadence.expected_day ?? ''} onChange={(event) => update({ cadence: { ...cadence, expected_day: event.target.value === '' ? null : event.target.valueAsNumber } })} /></label>
              {showAnchor ? <label>First due month<select value={cadence.anchor?.month ?? ''} onChange={(event) => update({
                cadence: { ...cadence, anchor: event.target.value ? { version: 1, month: Number(event.target.value) } : null },
              })}>
                <option value="" disabled={Boolean(expectation.cadence?.frequency === cadence.frequency && expectation.cadence.anchor)}>Not confirmed</option>
                {CALENDAR_MONTHS.map((month, index) => <option key={month} value={index + 1}>{month}</option>)}
              </select></label> : null}
            </> : null}
            {calendar?.rule_type === 'one_off' ? <>
              <label>Due window starts<input type="date" required max={calendar.due_end ?? undefined} value={calendar.due_start ?? ''} onChange={(event) => update({ calendar_rule: { ...calendar, due_start: event.target.value || null } })} /></label>
              <label>Due window ends<input type="date" required min={calendar.due_start ?? undefined} value={calendar.due_end ?? ''} onChange={(event) => update({ calendar_rule: { ...calendar, due_end: event.target.value || null } })} /></label>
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
          {showAnchor ? <p>Due dates repeat every {cadence?.frequency === 'quarterly' ? 'three months' : 'year'} from the first due month. Unconfirmed legacy schedules retain their existing timing until you choose and save a month.</p> : null}
          {cadence && cadence.grace_period_days > 0 ? (
            <p>
              The stored cadence grace is {cadence.grace_period_days} days; the schedule grace is {draft.grace_period_days} days.
              {calendar && ['one_off', 'annual_month', 'tax_year'].includes(calendar.rule_type)
                ? ' This calendar rule sets the due window instead of using cadence grace; schedule grace is added after that window.'
                : ' Coverage adds cadence grace to the due window, then adds schedule grace before marking an occurrence missing.'}
              {' '}Cadence grace is preserved when you edit this schedule.
            </p>
          ) : null}
        </section>
        <section id={`schedule-${index}-recognition`}>
          <h3>Recognition</h3>
          <div className="series-settings-fields">
            <CoveredPeriodConventionSelect value={draft.covered_period_convention ?? ''} onChange={(value) => update({ covered_period_convention: value })} />
          </div>
          <p>For a monthly schedule, January 12–February 11 can be labeled January by its start or February by its end. Without a recorded convention, choose a period for each document. Suggestions never confirm a match.</p>
          <p>Period confirmation checks this schedule’s recognition requirements. Known tag or document-type conflicts need an explicit override. A document must already belong to this series before its period can be confirmed, regardless of the series matching setting.</p>
          {rule ? <div className="series-settings-checks">
            <label><input type="checkbox" checked={rule.match_series} onChange={(event) => update({ fulfillment_rule: { ...rule, match_series: event.target.checked } })} /> Record series recognition requirement</label>
            <label><input type="checkbox" checked={rule.match_kind} onChange={(event) => update({ fulfillment_rule: { ...rule, match_kind: event.target.checked } })} /> Require matching document kind</label>
            <label><input type="checkbox" checked={rule.match_calendar_period} onChange={(event) => update({ fulfillment_rule: { ...rule, match_calendar_period: event.target.checked } })} /> Require matching covered period</label>
          </div> : <p>No recognition rule is recorded.</p>}
          {rule && (rule.match_kind || rule.match_calendar_period) ? <p>OWL cannot currently verify {rule.match_kind && rule.match_calendar_period ? 'document kind or covered period' : rule.match_kind ? 'document kind' : 'covered period'} from authoritative metadata. Proposed period matches remain unverified and open for review, not fulfilled or missing, unless you explicitly confirm receipt.</p> : null}
          <p>Other recognition and filing rules remain unchanged. Saving does not rewrite Paperless documents.</p>
        </section>
        <section id={`schedule-${index}-acquisition`}>
          <h3>Acquisition</h3>
          <div className="series-settings-fields">
            <label>Acquisition source<select value={draft.acquisition_source_id ?? ''} onChange={(event) => update({ acquisition_source_id: event.target.value || null })}>
              <option value="">Not configured</option>
              {draft.acquisition_source_id && !acquisitionSources.some((item) => item.id === draft.acquisition_source_id) ? <option value={draft.acquisition_source_id}>Unavailable source ({draft.acquisition_source_id})</option> : null}
              {acquisitionSources.map((item) => <option key={item.id} value={item.id}>{humanize(item.channel)} · {humanize(item.delivery_mode)}</option>)}
            </select></label>
            <label>Retrieval guidance<textarea maxLength={4000} rows={3} value={draft.acquisition_notes ?? ''} onChange={(event) => update({ acquisition_notes: event.target.value || null })} /></label>
          </div>
        </section>
        <section id={`schedule-${index}-filing`}>
          <h3>Filing</h3>
          {draft.title_convention ? <>
            <div className="series-settings-fields">
              <label>Paperless title convention<input required maxLength={256} value={draft.title_convention.template} onChange={(event) => update({ title_convention: { ...draft.title_convention!, template: event.target.value } })} /></label>
              <label>Example title<input required maxLength={128} value={draft.title_convention.example ?? ''} onChange={(event) => update({ title_convention: { ...draft.title_convention!, example: event.target.value } })} /></label>
              <label>Date basis<select value={draft.title_convention.date_basis} onChange={(event) => update({ title_convention: { ...draft.title_convention!, date_basis: event.target.value } })}>
                <option value="period">Covered period</option><option value="document_date">Document date</option>
              </select></label>
            </div>
            <details className="series-settings-title-fields">
              <summary>Available placeholders</summary>
              <dl>
                <dt><code>{'{period}'}</code></dt><dd>Confirmed covered period in title review.</dd>
                <dt><code>{'{series}'}</code></dt><dd>Series name in title review.</dd>
                <dt><code>{'{correspondent}'}</code></dt><dd>Paperless correspondent name.</dd>
                <dt><code>{'{kind}'}</code></dt><dd>OWL document kind, not necessarily the Paperless document type.</dd>
                <dt><code>{'{document_type}'}</code></dt><dd>Paperless document type name.</dd>
                <dt><code>{'{document_date}'}</code></dt><dd>Paperless document date.</dd>
                <dt><code>{'{subject}'}</code></dt><dd>The single matching tag in the schedule's any-of metadata policy.</dd>
              </dl>
              {tagBindings.map((binding, bindingIndex) => (
                <div key={bindingIndex}>
                  <dt><code>{`{tag_${binding.name || 'name'}}`}</code></dt>
                  <dd>{binding.parent || 'Choose a parent'} · {binding.mode === 'leaf' ? 'leaf name' : 'full tag path'}</dd>
                </div>
              ))}
              <p>Missing or ambiguous values require review.</p>
            </details>
            <details className="series-settings-title-fields">
              <summary>Tag-derived placeholders</summary>
              <p>Use a named tag below a parent, such as <code>Tax Form: W-2</code> or <code>Family: Avery</code>. Exactly one matching assigned tag is required. Names may appear in titles, downloads, and storage paths.</p>
              {tagBindings.map((binding, bindingIndex) => (
                <fieldset key={bindingIndex} className="series-settings-fields">
                  <legend>Tag placeholder {bindingIndex + 1}</legend>
                  <label>Name<input value={binding.name} maxLength={32} placeholder="form"
                    onChange={(event) => update({ title_convention: { ...draft.title_convention!, tag_bindings: tagBindings.map((item, i) => i === bindingIndex ? { ...item, name: event.target.value } : item) } })} /></label>
                  <label>Parent tag path<input value={binding.parent} maxLength={128} placeholder="Tax Form"
                    onChange={(event) => update({ title_convention: { ...draft.title_convention!, tag_bindings: tagBindings.map((item, i) => i === bindingIndex ? { ...item, parent: event.target.value } : item) } })} /></label>
                  <label>Insert<select value={binding.mode} onChange={(event) => update({ title_convention: { ...draft.title_convention!, tag_bindings: tagBindings.map((item, i) => i === bindingIndex ? { ...item, mode: event.target.value as 'leaf' | 'full_path' } : item) } })}>
                    <option value="leaf">Leaf name (W-2)</option><option value="full_path">Full path (Tax Form: W-2)</option>
                  </select></label>
                  <Button type="button" onClick={() => update({ title_convention: { ...draft.title_convention!, tag_bindings: tagBindings.filter((_, i) => i !== bindingIndex) } })}>Remove tag placeholder {bindingIndex + 1}</Button>
                </fieldset>
              ))}
              <Button type="button" disabled={tagBindings.length >= 4} onClick={() => update({ title_convention: { ...draft.title_convention!, tag_bindings: [...tagBindings, { name: '', parent: '', mode: 'leaf' }] } })}>Add tag placeholder</Button>
              {invalidTagBindings ? <p role="alert">Use unique lowercase names starting with a letter, choose a parent for each, and configure every tag placeholder used in the title.</p> : null}
            </details>
            <p>The example is descriptive; the template determines the proposed title. Saving does not rewrite Paperless documents.</p>
            <label>When a document joins this series
              <select value={draft.title_convention.on_add ?? 'review'} onChange={(event) => {
                const value = event.target.value;
                if (value === 'review' || value === 'automatic') {
                  update({ title_convention: { ...draft.title_convention!, on_add: value } });
                }
              }}>
                <option value="review">Ask me to review the title</option>
                <option value="automatic">Automatically rename when evidence is complete</option>
              </select>
            </label>
            <p>Automatic naming only runs after membership is confirmed, requires Paperless writes and a single unambiguous convention, and never changes accepted variations. Missing evidence and failures remain for review.</p>
            <label><input type="checkbox" checked={draft.title_convention.queue_enabled ?? true} onChange={(event) => update({ title_convention: { ...draft.title_convention!, queue_enabled: event.target.checked } })} /> Show title findings in Needs Review</label>
            <Button type="button" onClick={() => update({ title_convention: null })}>Remove title convention</Button>
          </> : <><p>No title convention is recorded.</p>
            <Button type="button" onClick={() => update({ title_convention: { template: '{period} - {series}', date_basis: 'period', example: '' } })}>Add title convention</Button></>}
        </section>
        <details className="series-settings-record">
          <summary>Review complete stored expectation</summary>
          <p>Additional policy and evidence are shown as stored and are not changed unless edited above.</p>
          <pre>{JSON.stringify(expectation, null, 2)}</pre>
        </details>
        {error ? <p className="series-settings-error" role="alert">Could not save this schedule: {error} Your edits are still here; try again.</p> : null}
        {saved ? <p role="status">Schedule saved.</p> : null}
        <div className="series-settings-actions">
          <Button type="submit" variant="primary" disabled={!dirty || !draft.name.trim() || needsAnchor || invalidTitleConvention}>Save this schedule</Button>
          <Button type="button" disabled={!dirty} onClick={() => { setDraft(expectation); setError(null); setSaved(false); }}>Discard changes</Button>
          <Link to={schedulePolicyTarget(expectation.source_correspondent_id, `?expectation=${encodeURIComponent(expectation.id)}${expectation.series_id ? `&series=${encodeURIComponent(expectation.series_id)}` : ''}`)}>Open full policy editor</Link>
        </div>
        <p>Save or discard changes here before opening the full policy editor. Review its settings before saving; it may change additional policy fields.</p>
      </fieldset>
    </form>
  );
}
