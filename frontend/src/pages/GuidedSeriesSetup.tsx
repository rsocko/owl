import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import GuidedSeriesAccountMatches from '../components/GuidedSeriesAccountMatches';
import CoveredPeriodConventionSelect from '../components/CoveredPeriodConventionSelect';
import AnnualPeriodTiming, { type AnnualPeriodTimingValue } from '../components/AnnualPeriodTiming';
import SeriesTimingSuggestion from '../components/SeriesTimingSuggestion';
import LoadingSkeleton from '../components/LoadingSkeleton';
import SeriesAcquisitionFields from '../components/SeriesAcquisitionFields';
import SeriesTitlePlaceholderFields from '../components/SeriesTitlePlaceholderFields';
import TitleCustomFieldBindings from '../components/TitleCustomFieldBindings';
import type { CustomFieldBinding } from '../lib/namingRules';
import { Button } from '../components/ui';
import { ApiError, endpoints } from '../lib/api';
import { correspondentTarget } from '../lib/routeTargets';
import { quarterlyTimingExample, recurringExpectedMonths, suggestSeriesTiming } from '../lib/seriesTiming';
import { DEFAULT_SERIES_TITLE_TEMPLATE, seriesSetupTitleError, seriesTitleExample } from '../lib/seriesTitleExample';
import { isRejectedSeriesSetup } from '../lib/seriesSetupRecovery';
import { accountSuffix, matchingAccountSuffix, relationshipContext, relationshipLabel, relationshipTarget } from '../lib/tyrionRelationships';
import SeriesProposals from './SeriesProposals';
import { proposeSeries, type SeriesProposal } from './seriesProposalGrouping';
import {
  type CadenceFrequency,
  CALENDAR_MONTHS,
  humanize,
  type SeriesAcquisition,
  type DocumentKind,
  type DocumentSeries,
  type DocumentSource,
  type ExternalSignal,
  type SourceDocument,
} from '../lib/documentSources';
import './guided-series-setup.css';

type Mode = 'recurring' | 'one_off' | 'irregular' | 'none';
type Frequency = CadenceFrequency;
type ProposalContext = { groups: SeriesProposal[]; groupId: string; selected: number[]; sourceActivated: boolean };
type SetupDraft = {
  name: string; kind: DocumentKind; mode: Mode; frequency: Frequency; anchorMonth: string;
  expectedDays: [string, string]; firstPayday: string;
  annualPeriodTiming?: AnnualPeriodTimingValue;
  periodConvention: 'start_date' | 'end_date' | 'ask_me' | ''; selected: number[]; reviewed: boolean;
  monitor: boolean; day: string; grace: string; dueStart: string; dueEnd: string;
  importance: 'routine' | 'important' | 'critical'; titleTemplate: string;
  customFieldBindings?: CustomFieldBinding[];
  acquisition?: SeriesAcquisition | null; acquisitionId?: string; acquisitionNotes: string;
  showAcquisitionCreator?: boolean;
  acquisitionChannel?: string; acquisitionDeliveryMode?: string; acquisitionInstructions?: string;
  acquisitionPortalUrl?: string; enableSource: boolean; proposals: SeriesProposal[] | null;
  activeProposal: string | null;
};
type PendingRequest = { requestId: string; body?: object; proposal?: ProposalContext; draft?: SetupDraft };
type LegacySetupBody = {
  series?: { name?: string; kind?: DocumentKind; document_ids?: number[] };
  schedule?: {
    expectation_mode?: Mode; covered_period_convention?: SetupDraft['periodConvention'];
    cadence?: { frequency?: Frequency; expected_day?: number; expected_days?: [number, number]; start_date?: string; anchor?: { month?: number }; annual_period_timing?: AnnualPeriodTimingValue } | null;
    monitoring_mode?: string; grace_period_days?: number; importance?: SetupDraft['importance'];
    calendar_rule?: { due_start?: string; due_end?: string } | null;
    title_convention?: { template?: string; custom_field_bindings?: CustomFieldBinding[] } | null;
    acquisition_source_id?: string | null; acquisition_notes?: string | null;
    acquisition?: SeriesAcquisition | null;
  } | null;
  disposition?: string | null;
};
const MAX_SELECTED_DOCUMENTS = 5000;

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'The request could not be completed. Please try again.';
}

function documentPriority(document: SourceDocument, kind: DocumentKind) {
  const type = document.document_type?.toLowerCase() ?? '';
  if (type.includes(humanize(kind).toLowerCase())) return 0;
  return type.includes('receipt') && kind !== 'receipt' ? 2 : 1;
}

export default function GuidedSeriesSetup() {
  const { correspondentId = '' } = useParams();
  const [params] = useSearchParams();
  const signalId = params.get('signal');
  return <SeriesSetup key={JSON.stringify([correspondentId, signalId])} sourceId={Number(correspondentId)} signalId={signalId} />;
}

function SeriesSetup({ sourceId, signalId }: { sourceId: number; signalId: string | null }) {
  const navigate = useNavigate();
  const [source, setSource] = useState<DocumentSource | null>(null);
  const [series, setSeries] = useState<DocumentSeries[]>([]);
  const [documents, setDocuments] = useState<SourceDocument[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadVersion, setLoadVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [account, setAccount] = useState<ExternalSignal | null>(null);
  const [step, setStep] = useState(0);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<DocumentKind>('statement');
  const [mode, setMode] = useState<Mode>('recurring');
  const [frequency, setFrequency] = useState<Frequency>('monthly');
  const [anchorMonth, setAnchorMonth] = useState('');
  const [expectedDays, setExpectedDays] = useState<[string, string]>(['1', '15']);
  const [firstPayday, setFirstPayday] = useState('');
  const [annualPeriodTiming, setAnnualPeriodTiming] = useState<AnnualPeriodTimingValue>('after');
  const [periodConvention, setPeriodConvention] = useState<'start_date' | 'end_date' | 'ask_me' | ''>('');
  const [selected, setSelected] = useState<number[]>([]);
  const [reviewed, setReviewed] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [monitor, setMonitor] = useState(signalId === null);
  const [day, setDay] = useState('28');
  const [grace, setGrace] = useState('7');
  const [dueStart, setDueStart] = useState('');
  const [dueEnd, setDueEnd] = useState('');
  const [importance, setImportance] = useState<'routine' | 'important' | 'critical'>('routine');
  const [titleTemplate, setTitleTemplate] = useState(DEFAULT_SERIES_TITLE_TEMPLATE);
  const [customFieldBindings, setCustomFieldBindings] = useState<CustomFieldBinding[]>([]);
  const [acquisition, setAcquisition] = useState<SeriesAcquisition | null>(null);
  const [legacyAcquisitionId, setLegacyAcquisitionId] = useState('');
  const [acquisitionNotes, setAcquisitionNotes] = useState('');
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [enableSource, setEnableSource] = useState(false);
  const [pending, setPending] = useState<PendingRequest | null>(null);
  const [unverifiedResultId, setUnverifiedResultId] = useState<string | null>(null);
  const [proposals, setProposals] = useState<SeriesProposal[] | null>(null);
  const [activeProposal, setActiveProposal] = useState<string | null>(null);
  const recoveryKey = `guided-series-request:${sourceId}`;

  useEffect(() => {
    const stored = sessionStorage.getItem(recoveryKey);
    if (!stored) return;
    try {
      const request = JSON.parse(stored) as PendingRequest;
      if (typeof request.requestId === 'string') setPending(request);
    } catch {
      setPending({ requestId: stored });
    }
  }, [recoveryKey]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setSource(null);
    setAccount(null);
    if (!Number.isSafeInteger(sourceId) || sourceId <= 0) {
      setError('The source route is invalid.');
      setLoading(false);
      return;
    }
    void Promise.all([
      endpoints.documentSources.get(sourceId) as Promise<DocumentSource>,
      endpoints.documentSources.series(sourceId) as Promise<DocumentSeries[]>,
      endpoints.documentSources.documents(sourceId) as Promise<SourceDocument[]>,
      signalId === null ? null : endpoints.documentSources.externalSignals(true) as Promise<ExternalSignal[]>,
    ]).then(([nextSource, nextSeries, nextDocuments, evidence]) => {
      if (!active) return;
      if (evidence) {
        const signal = evidence.find((item) => item.id === signalId);
        let recoveringAccount = false;
        try {
          const stored = JSON.parse(sessionStorage.getItem(recoveryKey) ?? 'null') as { body?: { signal_id?: string } } | null;
          recoveringAccount = stored?.body?.signal_id === signalId;
        } catch {
          // Older recovery records may contain only a request ID.
        }
        if ((!signal || nextSource.correspondent_id !== sourceId || !relationshipContext(signal, nextSource, nextSeries).canStart)
          && !recoveringAccount) {
          setError('This Tyrion account is not available for series setup. Review the current relationship before continuing.');
          return;
        }
        setAccount(signal ?? null);
      }
      setSource(nextSource);
      setSeries(nextSeries);
      setDocuments(nextDocuments);
    }).catch((loadError: unknown) => {
      if (active) setError(errorMessage(loadError));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [sourceId, signalId, loadVersion]);

  const suffix = account && accountSuffix(account);
  const assigned = useMemo(() => new Set(series.flatMap((item) => item.document_ids)), [series]);
  const matches = useMemo(() => documents
    .filter((document) => !assigned.has(document.id))
    .sort((a, b) => documentPriority(a, kind) - documentPriority(b, kind)
      || (suffix ? Number(matchingAccountSuffix(b, suffix)) - Number(matchingAccountSuffix(a, suffix)) : 0)
      || b.created.localeCompare(a.created)),
  [assigned, documents, kind, suffix]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const selectedDocuments = documents.filter((document) => selectedSet.has(document.id));
  const eligibleIds = useMemo(() => new Set(matches.map((document) => document.id)), [matches]);
  const selectionEligible = selected.every((id) => eligibleIds.has(id));
  const changeSelection = (next: number[]) => {
    if (next.length > MAX_SELECTED_DOCUMENTS) {
      setSelectionError('A series can contain at most 5,000 selected documents. This selection was not changed.');
      return;
    }
    setSelectionError(null);
    if (next.length === selected.length && next.every((id) => selectedSet.has(id))) return;
    setSelected(next);
    setReviewed(false);
  };
  const accountEvidence = new Set(selectedDocuments.map((document) => document.account_identifier_display).filter(Boolean));
  const unresolvedSelected = selectedDocuments.some((document) => !document.account_identifier_display?.trim() || document.account_identifier_source === 'extraction_failed');
  const schedule = mode === 'none' ? 'No schedule yet'
    : mode === 'irregular' ? 'Irregular, without missing-document alerts'
      : mode === 'one_off' ? `One document${dueEnd ? ` due by ${dueEnd}` : ''}`
        : frequency === 'semi_monthly' ? 'Twice a month'
          : frequency === 'biweekly' ? 'Every 2 weeks'
            : `Every ${frequency === 'monthly' ? 'month' : frequency === 'quarterly' ? 'quarter' : frequency === 'semi_annual' ? '6 months' : 'year'}`;
  const validTiming = mode === 'none' || mode === 'irregular' || (
    Number.isInteger(Number(grace)) && grace.trim() !== '' && Number(grace) >= 0 && Number(grace) <= 90
    && (mode === 'one_off' ? Boolean(dueStart && dueEnd && dueStart <= dueEnd)
      : frequency === 'semi_monthly'
        ? expectedDays.every((value) => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 31)
          && Number(expectedDays[0]) !== Number(expectedDays[1])
        : frequency === 'biweekly'
          ? /^\d{4}-\d{2}-\d{2}$/.test(firstPayday)
          : day.trim() !== '' && Number.isInteger(Number(day)) && Number(day) >= 1 && Number(day) <= 31)
  );
  const validAnchor = mode !== 'recurring' || !['quarterly', 'semi_annual', 'annual'].includes(frequency)
    || (Number.isInteger(Number(anchorMonth)) && Number(anchorMonth) >= 1 && Number(anchorMonth) <= 12);
  const monitoring = monitor && mode !== 'none' && mode !== 'irregular';
  const needsSourceConfirmation = monitoring && source?.disposition !== 'expectations_configured';
  const currentProposal = proposals?.find((group) => group.id === activeProposal && !group.savedId);
  const example = seriesTitleExample(titleTemplate, (currentProposal?.name ?? name).trim(), currentProposal?.kind ?? kind, source?.current_name, mode === 'recurring' && frequency === 'annual');
  const exampleTooLong = mode !== 'none' && titleTemplate.trim() !== '' && example.length > 128;
  const customNames = customFieldBindings.map(binding => binding.name);
  const invalidCustomBindings = customFieldBindings.some(binding => !/^[a-z][a-z0-9_]{0,31}$/.test(binding.name) || !binding.field_id)
    || new Set(customNames).size !== customNames.length;
  const titleError = mode === 'none' ? null : invalidCustomBindings
    ? 'Choose a unique lowercase name and a Paperless field for each custom placeholder.'
    : seriesSetupTitleError(titleTemplate, customNames);
  const timingDocuments = currentProposal
    ? documents.filter((document) => currentProposal.documentIds.includes(document.id))
    : selectedDocuments;
  const timingSuggestion = reviewed || currentProposal?.reviewed
    ? suggestSeriesTiming(timingDocuments, frequency)
    : null;

  const complete = (result: { series: DocumentSeries }, proposal?: ProposalContext) => {
    if (!result?.series?.id) throw new Error('The saved result did not identify a series.');
    sessionStorage.removeItem(recoveryKey);
    setPending(null);
    if (proposal) {
      setProposals(proposal.groups.map((group) => group.id === proposal.groupId ? { ...group, savedId: result.series.id } : group));
      setSelected(proposal.selected);
      setActiveProposal(null);
      setStep(3);
      setSource((current) => current && proposal.sourceActivated ? { ...current, disposition: 'expectations_configured' } : current);
    } else navigate(`/coverage/series/${result.series.id}`, { replace: true });
  };

  const restoreRejected = (request: PendingRequest, rejection: ApiError) => {
    const draft = request.draft;
    if (!draft) {
      const body = request.body as LegacySetupBody | undefined;
      if (body?.series) {
        const schedule = body.schedule;
        setName(body.series.name ?? ''); setKind(body.series.kind ?? 'statement');
        setSelected(request.proposal?.selected ?? body.series.document_ids ?? []);
        setMode(schedule?.expectation_mode ?? 'none');
        setFrequency(schedule?.cadence?.frequency ?? 'monthly');
        setAnchorMonth(schedule?.cadence?.anchor?.month?.toString() ?? '');
        const savedPayDays = schedule?.cadence?.expected_days;
        setExpectedDays(savedPayDays ? [String(savedPayDays[0]), String(savedPayDays[1])] : ['1', '15']);
        setFirstPayday(schedule?.cadence?.start_date ?? '');
        setAnnualPeriodTiming(schedule?.cadence?.annual_period_timing ?? 'after');
        setPeriodConvention(schedule?.covered_period_convention ?? '');
        setMonitor(schedule?.monitoring_mode !== 'none' && Boolean(schedule?.monitoring_mode));
        setDay(schedule?.cadence?.expected_day?.toString() ?? '28');
        setGrace(schedule?.grace_period_days?.toString() ?? '7');
        setDueStart(schedule?.calendar_rule?.due_start ?? '');
        setDueEnd(schedule?.calendar_rule?.due_end ?? '');
        setImportance(schedule?.importance ?? 'routine');
        setTitleTemplate(schedule?.title_convention?.template ?? DEFAULT_SERIES_TITLE_TEMPLATE);
        setCustomFieldBindings(schedule?.title_convention?.custom_field_bindings ?? []);
        setAcquisition(schedule?.acquisition ?? null);
        setLegacyAcquisitionId(schedule?.acquisition_source_id ?? '');
        setAcquisitionNotes(schedule?.acquisition_notes ?? '');
        setEnableSource(body.disposition === 'expectations_configured');
        setProposals(request.proposal?.groups ?? null);
        setActiveProposal(request.proposal?.groupId ?? null);
        setStep(2);
      } else {
        setStep(0);
      }
    } else {
      setName(draft.name); setKind(draft.kind); setMode(draft.mode); setFrequency(draft.frequency);
      setAnchorMonth(draft.anchorMonth); setExpectedDays(draft.expectedDays ?? ['1', '15']); setFirstPayday(draft.firstPayday ?? ''); setPeriodConvention(draft.periodConvention);
      setAnnualPeriodTiming(draft.annualPeriodTiming ?? 'after');
      setSelected(draft.selected); setReviewed(draft.reviewed); setMonitor(draft.monitor);
      setDay(draft.day); setGrace(draft.grace); setDueStart(draft.dueStart); setDueEnd(draft.dueEnd);
      setImportance(draft.importance); setTitleTemplate(draft.titleTemplate); setCustomFieldBindings(draft.customFieldBindings ?? []);
      setAcquisition(draft.acquisition ?? (draft.showAcquisitionCreator && draft.acquisitionChannel && draft.acquisitionDeliveryMode
        ? { channel: draft.acquisitionChannel, delivery_mode: draft.acquisitionDeliveryMode, instructions: draft.acquisitionInstructions || null, portal_url: draft.acquisitionPortalUrl || null }
        : null)); setLegacyAcquisitionId(draft.acquisitionId ?? '');
      setAcquisitionNotes(draft.acquisitionNotes); setEnableSource(draft.enableSource);
      setProposals(draft.proposals); setActiveProposal(draft.activeProposal); setStep(2);
    }
    sessionStorage.removeItem(recoveryKey);
    setPending(null);
    setError(`No series was created: ${rejection.message}. Review your choices or return to matches, correct the issue, and submit again.${draft ? '' : ' This older recovery record did not include a complete draft; check all restored fields.'}`);
  };

  const checkRecovery = async () => {
    if (!pending) return;
    setSaving(true);
    setError(null);
    try {
      if (!pending.body) {
        const result = await endpoints.documentSources.getSeriesSetup(pending.requestId) as { series: DocumentSeries };
        setUnverifiedResultId(result.series.id);
        setError('A saved result exists, but this older recovery record has no request to compare. Inspect the series before taking further action; recovery remains open.');
        return;
      }
      complete(await endpoints.documentSources.checkSeriesSetup(pending.requestId, pending.body) as { series: DocumentSeries }, pending.proposal);
    } catch (recoveryError) {
      if (isRejectedSeriesSetup(recoveryError)) {
        if (!pending.body) {
          setError('This older recovery record has no request to compare with the rejection. Check the reviewed series before taking further action; recovery remains open.');
          return;
        }
        restoreRejected(pending, recoveryError);
        return;
      }
      setError(recoveryError instanceof ApiError && recoveryError.status === 404
        ? 'No completed setup was found yet. Check again before starting another setup; the original request may still be processing.'
        : `Could not check the saved result: ${errorMessage(recoveryError)}`);
    } finally {
      setSaving(false);
    }
  };

  const cancelRecovery = async (request: PendingRequest) => {
    setSaving(true);
    setError(null);
    try {
      await endpoints.documentSources.cancelSeriesSetup(request.requestId);
      restoreRejected(request, new ApiError('The pending request was canceled', 409));
    } catch (cancelError) {
      setError(`Could not cancel the pending request: ${errorMessage(cancelError)}. Check the saved result before starting another setup.`);
    } finally {
      setSaving(false);
    }
  };

  const submit = async (request: PendingRequest & { body: object }) => {
    setSaving(true);
    setError(null);
    try {
      sessionStorage.setItem(recoveryKey, JSON.stringify(request));
    } catch {
      setError('Browser session storage is unavailable. Enable it before saving so OWL can safely recover an interrupted request.');
      setSaving(false);
      return;
    }
    setPending(request);
    try {
      complete(await endpoints.documentSources.setupSeries(request.body) as { series: DocumentSeries }, request.proposal);
    } catch (saveError) {
      if (isRejectedSeriesSetup(saveError)) {
        restoreRejected(request, saveError);
      } else {
        setError(`The save result is unknown: ${errorMessage(saveError)}. Retry the same request or check its result before starting another setup.`);
      }
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    const targetName = currentProposal?.name.trim() ?? name.trim();
    const targetKind = currentProposal?.kind ?? kind;
    const targetDocuments = currentProposal?.documentIds ?? selected;
    if (targetDocuments.length > MAX_SELECTED_DOCUMENTS || (!currentProposal && !selectionEligible)) {
      setError('The selected documents exceed the 5,000-document limit or are no longer eligible. Return to matches and review the selection.');
      return;
    }
    if (!source || !targetName || (proposals && (!currentProposal || !currentProposal.reviewed || !targetDocuments.length)) || !validTiming || !validAnchor || exampleTooLong || titleError || saving
      || (needsSourceConfirmation && !enableSource) || (monitoring && source.lifecycle !== 'active')) return;
    if (typeof crypto.randomUUID !== 'function') {
      setError('A secure browser connection is required to save this series safely.');
      return;
    }
    const policy = {
      expectation_mode: mode,
      covered_period_convention: periodConvention || null,
      status: 'confirmed',
      cadence: mode === 'recurring' ? {
        frequency, availability_delay_days: 0, grace_period_days: 0,
        ...(frequency === 'semi_monthly' ? { expected_days: expectedDays.map(Number) } : {}),
        ...(frequency === 'biweekly' ? { start_date: firstPayday } : {}),
        ...(frequency === 'semi_monthly' || frequency === 'biweekly' ? {} : { expected_day: Number(day) }),
        ...(['quarterly', 'semi_annual', 'annual'].includes(frequency) ? { anchor: { version: 1, month: Number(anchorMonth) } } : {}),
        ...(frequency === 'annual' ? { annual_period_timing: annualPeriodTiming } : {}),
      } : null,
      monitoring_mode: monitoring ? (mode === 'one_off' ? 'deadline' : 'presence') : 'none',
      calendar_rule: mode === 'one_off' ? {
        rule_type: 'one_off', occurrence_id: `source-${sourceId}-${dueEnd}`, due_start: dueStart, due_end: dueEnd, occurrence_status: 'pending',
      } : null,
      grace_period_days: mode === 'recurring' || mode === 'one_off' ? Number(grace) : 0,
      importance,
      fulfillment_rule: { match_series: true, match_kind: true, match_calendar_period: monitoring, required_tag_ids: [], required_document_type_id: null },
      evidence: { source: 'user', reason_codes: ['user_confirmed_series'], confidence: null, sample_size: targetDocuments.length, observed_from: null, observed_to: null },
      title_convention: titleTemplate.trim() ? {
        template: titleTemplate.trim(),
        date_basis: 'period',
        example,
        ...(customFieldBindings.length ? { custom_field_bindings: customFieldBindings } : {}),
      } : null,
      acquisition,
      acquisition_source_id: legacyAcquisitionId || null,
      acquisition_notes: acquisitionNotes.trim() || null,
    };
    const requestId = crypto.randomUUID();
    const body = {
      request_id: requestId,
      series: { source_correspondent_id: sourceId, name: targetName, kind: targetKind, document_ids: targetDocuments },
      schedule: mode === 'none' ? null : policy,
      disposition: needsSourceConfirmation && enableSource ? 'expectations_configured' : null,
      ...(signalId !== null ? { signal_id: signalId } : {}),
    };
    const draft: SetupDraft = {
      name, kind, mode, frequency, anchorMonth, annualPeriodTiming, periodConvention, selected, reviewed, monitor, customFieldBindings,
      expectedDays, firstPayday,
      day, grace, dueStart, dueEnd, importance, titleTemplate, acquisition, acquisitionId: legacyAcquisitionId, acquisitionNotes,
      enableSource, proposals, activeProposal,
    };
    const proposal = currentProposal && proposals ? { groups: proposals, groupId: currentProposal.id, selected, sourceActivated: Boolean(needsSourceConfirmation && enableSource) } : undefined;
    await submit({ requestId, body, proposal, draft });
  };

  if (loading) return <div className="guided-series-state"><LoadingSkeleton label="Loading source and documents…" variant="form" rows={3} /></div>;
  if (!source) return <div className="guided-series-state" role="alert"><p>{error}</p><Button onClick={() => setLoadVersion((value) => value + 1)}>Retry</Button>{signalId && Number.isSafeInteger(sourceId) && sourceId > 0
    ? <> <Link to={relationshipTarget(sourceId, signalId)}>Review relationship</Link></>
    : <> <Link to={correspondentTarget()}>Back to correspondents</Link></>}</div>;

  return (
    <main className="guided-series">
      <Link to={correspondentTarget(sourceId)} className="guided-series-back">← Back to {source.current_name}</Link>
      <h1>Set up a series</h1>
      <p>Tell OWL what you expect, then review the documents that may belong together.</p>
      {account ? <p className="guided-series-context">Tyrion account: <Link to={relationshipTarget(sourceId, account.id)}>{relationshipLabel(account)}</Link>. Each series created here will be linked to this account. This is the account the documents describe, not the account used to pay.</p> : null}
      <div className="guided-series-layout">
        <nav aria-label="Setup progress"><ol>{['Describe', 'Review matches', 'Confirm'].map((label, index) => (
          <li key={label} aria-current={(step === 3 ? 1 : step) === index ? 'step' : undefined}><span>{index + 1}</span> {label}</li>
        ))}</ol></nav>
        <section className="guided-series-panel">
          {error ? <div className="guided-series-error" role="alert">{error}</div> : null}
          {pending ? <>
            <h2>Check the setup result</h2>
            <p>The save may have completed. Check its result before creating another series.</p>
            <p>The submitted request is retained in this browser tab for safe retry until its result is known.</p>
            <p>You can cancel an unsaved request and return to editing. If it was already saved, OWL will keep recovery open.</p>
            {unverifiedResultId ? <Link to={`/coverage/series/${encodeURIComponent(unverifiedResultId)}`}>Inspect the saved series</Link> : null}
            <div className="guided-series-actions"><Button disabled={saving} onClick={() => void checkRecovery()}>Check saved result</Button>{pending.body ? <><Button disabled={saving} onClick={() => void cancelRecovery(pending)}>Cancel request and edit</Button><Button variant="primary" disabled={saving} onClick={() => void submit({ ...pending, body: pending.body! })}>Retry the same request</Button></> : null}</div>
          </> : step === 0 ? <>
            <h2>What are you looking for?</h2>
            <p>Start with the context you already have. A linked account does not determine what to expect.</p>
            <div className="guided-series-context">Paperless correspondent: <strong>{source.current_name}</strong></div>
            <label>What document do you expect?<input maxLength={200} value={name} onChange={(event) => setName(event.target.value)} aria-describedby="series-name-tip" /></label>
            <p id="series-name-tip" className="guided-series-hint">This becomes the series name. Try “Credit card” or “Checking · 4821”; the correspondent is shown separately. OWL does not search by meaning.</p>
            <div className="guided-series-fields">
              <label>Document kind<select value={kind} onChange={(event) => setKind(event.target.value as DocumentKind)}>{['statement', 'tax_document', 'renewal', 'invoice', 'bill', 'record', 'receipt', 'paycheck', 'other'].map((value) => <option key={value} value={value}>{humanize(value)}</option>)}</select></label>
              <label>What should happen?<select value={mode} onChange={(event) => setMode(event.target.value as Mode)}><option value="recurring">Expect a recurring document</option><option value="one_off">Expect one document by a deadline</option><option value="irregular">Keep an irregular series, without alerts</option><option value="none">Create a series without a schedule</option></select></label>
            </div>
            {mode === 'recurring' ? <label>How often?<select value={frequency} onChange={(event) => { const next = event.target.value as Frequency; setFrequency(next); setAnchorMonth(next === 'quarterly' ? '3' : next === 'semi_annual' ? '6' : ''); }}><option value="monthly">Every month</option><option value="semi_monthly">Twice a month</option><option value="biweekly">Every 2 weeks</option><option value="quarterly">Every quarter</option><option value="semi_annual">Every 6 months</option><option value="annual">Every year</option></select></label> : null}
            {mode === 'recurring' && frequency === 'semi_monthly' ? <div className="guided-series-fields">
              {expectedDays.map((value, index) => <label key={index}>Expected payday {index + 1}<input type="number" min="1" max="31" required value={value} onChange={(event) => setExpectedDays((current) => current.map((day, dayIndex) => dayIndex === index ? event.target.value : day) as [string, string])} /></label>)}
              <p className="guided-series-hint">Choose two calendar days. Days beyond a month’s last day fall on its final day.</p>
            </div> : null}
            {mode === 'recurring' && frequency === 'biweekly' ? <label>First expected payday<input type="date" required value={firstPayday} onChange={(event) => setFirstPayday(event.target.value)} /></label> : null}
            <div className="guided-series-actions"><Button disabled={!name.trim()} onClick={() => { setSelected([]); setReviewed(false); setSelectionError(null); setStep(2); }}>Continue without history</Button><Button variant="primary" disabled={!name.trim()} onClick={() => setStep(1)}>Find possible matches</Button></div>
          </> : null}
          {!pending && step === 1 ? <>
            <h2>Review possible matches</h2>
            <p>Select only documents that belong to this particular series. Nothing is added until you confirm.</p>
            {suffix && matches.some((document) => matchingAccountSuffix(document, suffix)) ? <p className="guided-series-hint">Within each document type, evidence ending in {suffix} appears first. A shared ending does not identify an account; other documents are still available.</p> : null}
            <p className="guided-series-hint">OWL checks these assignments again when you save. Later membership changes may affect them.</p>
            {series.length ? <details><summary>Existing series</summary>{series.map((item) => <p key={item.id}><Link to={`/coverage/series/${item.id}`}>{item.name}</Link> · {item.document_ids.length} documents</p>)}</details> : null}
            <GuidedSeriesAccountMatches documents={matches} selected={selected} priority={(document) => documentPriority(document, kind)} onSelectionChange={changeSelection} selectionError={selectionError} />
            {accountEvidence.size > 1 ? <p className="guided-series-warning">Different account identifiers are selected. Only group them if you have verified they belong together.</p> : null}
            {unresolvedSelected ? <p className="guided-series-warning">Some selected documents have unresolved account evidence. Review each document before adding it to this series.</p> : null}
            <p className="guided-series-hint">Membership does not confirm which period a document fulfills. Review period matches separately in coverage.</p>
            {selected.length ? <label className="guided-series-check"><input type="checkbox" checked={reviewed} onChange={(event) => setReviewed(event.target.checked)} /> I reviewed the selected documents and their account evidence.</label> : null}
            <div className="guided-series-actions"><Button onClick={() => setStep(0)}>Back</Button>{selected.length ? <Button disabled={!selectionEligible} onClick={() => { setProposals(proposeSeries(selectedDocuments, source.current_name)); setStep(3); }}>Propose separate series</Button> : null}<Button variant="primary" disabled={!selectionEligible || selected.length > 0 && !reviewed} onClick={() => setStep(2)}>Continue to settings</Button></div>
          </> : null}
          {!pending && step === 3 && proposals ? <SeriesProposals documents={selectedDocuments} groups={proposals} onChange={setProposals} onReview={(id) => { setActiveProposal(id); setStep(2); }} onBack={() => {
            if (proposals.some((group) => group.savedId)) navigate(correspondentTarget(sourceId));
            else { setProposals(null); setActiveProposal(null); setStep(1); }
          }} /> : null}
          {!pending && step === 2 ? <>
            <h2>Confirm what OWL should watch for</h2>
            <p>Your document grouping and missing-document alert are separate decisions.</p>
            <div className="guided-series-context"><strong>{currentProposal?.name ?? name}</strong> · {currentProposal ? `${humanize(currentProposal.kind)} · ` : ''}{schedule}. {(currentProposal?.documentIds ?? selected).length} selected {(currentProposal?.documentIds ?? selected).length === 1 ? 'document' : 'documents'}.</div>
            {currentProposal ? <p>These settings apply only to this series. Other proposals must be reviewed and confirmed separately.</p> : null}
            {mode !== 'irregular' && mode !== 'none' ? <label className="guided-series-check"><input type="checkbox" checked={monitor} onChange={(event) => setMonitor(event.target.checked)} /> Monitor for a missing document</label> : <p>No missing-document alerts will be created.</p>}
            {mode !== 'none' ? <p className="guided-series-hint">This schedule requires document kind{monitoring ? ' and covered-period' : ''} recognition. OWL cannot currently verify {monitoring ? 'either requirement' : 'document kind'} from authoritative metadata. A proposed period match remains unverified and open for review, not fulfilled or missing, unless you explicitly confirm it was received.</p> : null}
            {mode === 'recurring' ? <div className="guided-series-fields">{!['semi_monthly', 'biweekly'].includes(frequency) ? <label>Expected near day of the month<input type="number" min="1" max="31" value={day} onChange={(event) => setDay(event.target.value)} /></label> : null}<label>Extra days before alert<input type="number" min="0" max="90" value={grace} onChange={(event) => setGrace(event.target.value)} /></label></div> : null}
            {mode === 'recurring' && timingSuggestion ? <SeriesTimingSuggestion
              key={`${frequency}-${timingSuggestion.expectedDay}-${timingSuggestion.graceDays}-${timingSuggestion.periodCount}-${timingSuggestion.observedTo}`}
              suggestion={timingSuggestion}
              onApply={() => {
                setDay(String(timingSuggestion.expectedDay));
                setGrace(String(timingSuggestion.graceDays));
              }}
            /> : null}
            {mode === 'recurring' && ['quarterly', 'semi_annual', 'annual'].includes(frequency) ? <div>
              <label>One expected month<select value={anchorMonth} onChange={(event) => setAnchorMonth(event.target.value)}>
                <option value="">Choose a month</option>
                {CALENDAR_MONTHS.map((month, index) => <option key={month} value={index + 1}>{month}</option>)}
              </select></label>
              <p className="guided-series-hint">Choose a month when documents are expected, often the month on the document date. This is not a payment due date. {anchorMonth ? `Expected months: ${recurringExpectedMonths(frequency, Number(anchorMonth))}.` : ''}</p>
              {frequency === 'quarterly' || frequency === 'semi_annual' ? <p className="guided-series-hint">{frequency === 'quarterly' ? 'Calendar quarters end in March, June, September and December.' : 'Calendar half-years end in June and December.'} Choose a different month if the document dates differ. This choice does not determine the covered period.</p> : null}
              {frequency === 'quarterly' ? <p className="guided-series-hint">{quarterlyTimingExample(Number(anchorMonth), Number(day))}</p> : null}
              <p className="guided-series-hint">OWL compares document dates with this window and uses it for monitoring.</p>
              {frequency === 'annual' ? <AnnualPeriodTiming value={annualPeriodTiming} month={anchorMonth ? Number(anchorMonth) : null} onChange={setAnnualPeriodTiming} /> : null}
            </div> : null}
            {mode === 'one_off' ? <div className="guided-series-fields"><label>Availability window starts<input type="date" value={dueStart} onChange={(event) => setDueStart(event.target.value)} /></label><label>Availability window ends<input type="date" value={dueEnd} onChange={(event) => setDueEnd(event.target.value)} /></label><label>Extra days before alert<input type="number" min="0" max="90" value={grace} onChange={(event) => setGrace(event.target.value)} /></label></div> : null}
            {mode === 'recurring' || mode === 'one_off' ? <p className="guided-series-hint">Extra days delay missing-document alerts after the expected window; they do not extend the window shown in Coverage. They are saved even when monitoring is off.</p> : null}
            {mode === 'recurring' && frequency !== 'semi_annual' ? <p className="guided-series-hint">OWL can suggest a period from the document date. Review each suggestion before confirming; the expected window is separate.</p> : null}
            {monitoring && source.lifecycle !== 'active' ? <p className="guided-series-warning">This correspondent is not active. Monitoring cannot be enabled until it is active.</p> : null}
            {needsSourceConfirmation && source.lifecycle === 'active' ? <label className="guided-series-check"><input type="checkbox" checked={enableSource} onChange={(event) => setEnableSource(event.target.checked)} /> Enable expectations for this correspondent. This may also enable its other confirmed schedules.</label> : null}
            {mode !== 'none' ? <details open={moreOptionsOpen || Boolean(titleError)} onToggle={(event) => setMoreOptionsOpen(event.currentTarget.open)}><summary>More options: filing and retrieval</summary>
              {frequency === 'monthly' && mode === 'recurring' ? <><CoveredPeriodConventionSelect value={periodConvention} onChange={setPeriodConvention} />
              <p className="guided-series-hint">Optional: for a monthly range such as January 12–February 11, use the start to suggest January or the end to suggest February. This does not change document-date suggestions.</p></> : null}
              <label>Importance<select value={importance} onChange={(event) => setImportance(event.target.value as typeof importance)}><option value="routine">Routine</option><option value="important">Important</option><option value="critical">Critical</option></select></label>
              <label>Paperless title convention<input maxLength={256} value={titleTemplate} onChange={(event) => setTitleTemplate(event.target.value)} aria-invalid={Boolean(titleError)} aria-describedby={titleError ? 'guided-title-error' : undefined} /></label>
              {titleTemplate.trim() ? <p className="guided-series-hint">Example title: {example}</p> : null}
              {titleError ? <p id="guided-title-error" className="guided-series-warning" role="alert">{titleError}</p> : null}
              <details className="guided-series-title-fields">
                <summary>Available placeholders</summary>
                <SeriesTitlePlaceholderFields />
                <p>Missing required or ambiguous values require review.</p>
                <p>Tag-derived placeholders can be configured later in series settings.</p>
              </details>
              <details><summary>Custom field placeholders</summary>
                <TitleCustomFieldBindings bindings={customFieldBindings} onChange={setCustomFieldBindings} />
              </details>
              {exampleTooLong ? <p className="guided-series-warning" role="alert">The example title exceeds 128 characters. Shorten the convention or series name.</p> : null}
              <p className="guided-series-hint">Saving settings does not change Paperless documents.</p>
              <SeriesAcquisitionFields acquisition={acquisition} notes={acquisitionNotes} onChange={(next, notes) => { if (next !== acquisition) setLegacyAcquisitionId(''); setAcquisition(next); setAcquisitionNotes(notes); }} />
              {legacyAcquisitionId && !acquisition ? <p role="alert">This recovered draft references an older acquisition source. Choose a method to replace it, or save to retain the reference.</p> : null}
            </details> : null}
            {!validTiming ? <p className="guided-series-warning">Enter a valid availability window or a day from 1 to 31 and grace period from 0 to 90 days.</p> : null}
            {!validAnchor ? <p className="guided-series-warning">Choose an expected month to confirm this schedule.</p> : null}
            <div className="guided-series-actions"><Button disabled={saving} onClick={() => setStep(currentProposal ? 3 : 1)}>Back</Button><Button variant="primary" disabled={saving || !validTiming || !validAnchor || exampleTooLong || Boolean(titleError) || (needsSourceConfirmation && !enableSource) || (monitoring && source.lifecycle !== 'active')} onClick={() => void save()}>{saving ? 'Saving…' : 'Create series'}</Button></div>
            <p className="guided-series-hint">Choices stay while this setup is open. Leaving discards unfinished choices.</p>
          </> : null}
        </section>
        <aside className="guided-series-summary" aria-label="Current choices"><h2>Your choices</h2><p>Updated as you explore.</p><dl><dt>Source</dt><dd>{source.current_name}</dd><dt>Expected document</dt><dd>{name || 'Not described yet'}</dd><dt>Schedule</dt><dd>{schedule}</dd><dt>Selected documents</dt><dd>{selected.length}</dd></dl><p>A series holds documents and settings together. It can start empty; monitoring is optional.</p></aside>
      </div>
    </main>
  );
}
