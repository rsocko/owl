import { useCallback, useEffect, useRef, useState } from 'react';
import { CircleHelp, ScanLine } from 'lucide-react';
import { Button, ErrorState, Modal, SkeletonLoader, Toast, Tooltip, TooltipProvider } from '../ui';
import { endpoints } from '../../lib/api';
import { CheckExtractionFailure, type CheckExtractionDiagnostics, type CheckExtractionProgress } from '../../lib/checkExtraction';
import type { AccountIdentifierClass } from '../../lib/accountIdentifier';
import DocumentDetailsFields, { type MetadataCheck } from './DocumentDetailsFields';
import SaveSplitButton from './SaveSplitButton';
import {
  applyMetadataSuggestion, errorMessage, formatConflictValue, initialMetadata, omitConflictField,
  sourceConflictDetails, sparseMetadataPatch,
  type DetailLayoutSettings, type IntakeCore, type IntakeSavePayload, type MetadataDraft, type PendingWriteConflict, type ReviewField,
  type CheckExtractionResult, type Suggestion, type TaxonomyKind, type TaxonomyValue,
} from './documentDetailsModel';

const CHECK_EXTRACTION_TRUST_STORAGE_KEY = 'owl_check_extraction_trusted_route';

export default function DocumentDetailsEditor({
  documentId,
  onDirtyChange,
  onSaved,
  onSaveAndNext,
  canSaveAndNext = false,
}: {
  documentId: number;
  onDirtyChange: (dirty: boolean) => void;
  onSaved: () => void;
  onSaveAndNext?: () => void;
  canSaveAndNext?: boolean;
}) {
  const [core, setCore] = useState<IntakeCore | null>(null);
  const [metadata, setMetadata] = useState<MetadataDraft | null>(null);
  const [baseline, setBaseline] = useState<MetadataDraft | null>(null);
  const [accountClass, setAccountClass] = useState<AccountIdentifierClass>('service_account');
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [dismissedSuggestions, setDismissedSuggestions] = useState<string[]>([]);
  const [undoDismissal, setUndoDismissal] = useState<string[]>([]);
  const [dismissalError, setDismissalError] = useState('');
  const [sources, setSources] = useState<Record<string, { available: boolean; error?: string | null }>>({});
  const [cached, setCached] = useState(false);
  const [suggestionsAvailable, setSuggestionsAvailable] = useState(false);
  const [suggestionsStale, setSuggestionsStale] = useState(false);
  const [loading, setLoading] = useState(true);
  const [detailLayout, setDetailLayout] = useState<DetailLayoutSettings | null>(null);
  const [layoutLoading, setLayoutLoading] = useState(true);
  const [layoutError, setLayoutError] = useState('');
  const [layoutRetry, setLayoutRetry] = useState(0);
  const [loadingSuggestions, setLoadingSuggestions] = useState(true);
  const [error, setError] = useState('');
  const [suggestionError, setSuggestionError] = useState('');
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [saveError, setSaveError] = useState('');
  const [toast, setToast] = useState<{ message: string; tone: 'success' | 'warning' | 'error' } | null>(null);
  const [metadataCheckFeedback, setMetadataCheckFeedback] = useState<{ text: string; error: boolean } | null>(null);
  const [conflict, setConflict] = useState<PendingWriteConflict | null>(null);
  const [confirmExtraction, setConfirmExtraction] = useState(false);
  const [checkExtraction, setCheckExtraction] = useState<CheckExtractionResult | null>(null);
  const [checkError, setCheckError] = useState('');
  const [checkDiagnostics, setCheckDiagnostics] = useState<CheckExtractionDiagnostics | null>(null);
  const [checkProgress, setCheckProgress] = useState<CheckExtractionProgress | null>(null);
  const [savedCheckNotice, setSavedCheckNotice] = useState('');
  const [loadingSavedCheck, setLoadingSavedCheck] = useState(true);
  const [savedCheckLoadFailed, setSavedCheckLoadFailed] = useState(false);
  const [savedCheckRetry, setSavedCheckRetry] = useState(0);
  const [draftReset, setDraftReset] = useState(0);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [trustedCheckExtractionRoute, setTrustedCheckExtractionRoute] = useState(
    () => window.localStorage.getItem(CHECK_EXTRACTION_TRUST_STORAGE_KEY) === 'true',
  );
  const [trustCheckExtractionRouteOnConfirm, setTrustCheckExtractionRouteOnConfirm] = useState(false);
  const extractionController = useRef<AbortController | null>(null);
  const extractionGeneration = useRef(0);
  const activeDocumentId = useRef(documentId);
  activeDocumentId.current = documentId;
  const hasSavedCheck = useRef(false);
  const saveAndNext = useRef(false);

  useEffect(() => {
    let active = true;
    setLayoutLoading(true);
    setLayoutError('');
    void endpoints.documentViews.fieldSettings().then((settings) => {
      if (active) setDetailLayout(settings as DetailLayoutSettings);
    }).catch((reason: unknown) => {
      if (active) {
        setDetailLayout(null);
        setLayoutError(errorMessage(reason));
      }
    }).finally(() => {
      if (active) setLayoutLoading(false);
    });
    return () => { active = false; };
  }, [layoutRetry]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await endpoints.intake.documentCore(documentId) as IntakeCore;
      if (next.document.id !== documentId) throw new Error('Unexpected document returned.');
      setCore(next);
      setMetadata(initialMetadata(next));
      setBaseline(initialMetadata(next, true));
      setAccountClass(next.document.review_fields?.find(
        (field) => field.field_key === 'account_identifier',
      )?.identifier_class || 'service_account');
      return true;
    } catch (loadError) {
      setError(errorMessage(loadError));
      return false;
    } finally {
      setLoading(false);
    }
  }, [documentId]);

  const loadSuggestions = useCallback(async (refresh = false) => {
    setLoadingSuggestions(true);
    setSuggestionError('');
    try {
      const response = await endpoints.intake.documentSuggestions(documentId, refresh);
      const result = response as {
        suggestions: Suggestion[];
        dismissed_suggestions: string[];
        suggestion_sources: Record<string, { available: boolean; error?: string | null }>;
        cached: boolean;
        has_snapshot: boolean;
        stale: boolean;
      };
      if (activeDocumentId.current !== documentId) return false;
      if (!Array.isArray(result.dismissed_suggestions)) {
        throw new Error('The saved suggestion dismissals were not returned.');
      }
      const paperlessSources = Object.entries(result.suggestion_sources)
        .filter(([source]) => source === 'paperless_ml' || source === 'paperless_ai');
      if (refresh && paperlessSources.length
        && !paperlessSources.some(([, source]) => source.available)) {
        throw new Error('All suggestion services are unavailable. Existing dismissals were kept.');
      }
      setSuggestions(result.suggestions);
      setDismissedSuggestions(result.dismissed_suggestions);
      setUndoDismissal([]);
      setDismissalError('');
      setSources(result.suggestion_sources);
      setCached(result.cached);
      setSuggestionsAvailable(result.has_snapshot);
      setSuggestionsStale(result.stale);
      return true;
    } catch (suggestionsError) {
      if (activeDocumentId.current === documentId) setSuggestionError(errorMessage(suggestionsError));
      return false;
    } finally {
      if (activeDocumentId.current === documentId) setLoadingSuggestions(false);
    }
  }, [documentId]);

  useEffect(() => {
    setCheckExtraction(null);
    setDismissedSuggestions([]);
    setUndoDismissal([]);
    setDismissalError('');
    setCheckError('');
    setConfirmExtraction(false);
    setBusy('');
    setSaveError('');
    setToast(null);
    setCheckDiagnostics(null);
    setCheckProgress(null);
    setSavedCheckNotice('');
    setLoadingSavedCheck(true);
    hasSavedCheck.current = false;
    setMetadataCheckFeedback(null);
    void load();
    void loadSuggestions();
    return () => {
      extractionGeneration.current += 1;
      extractionController.current?.abort();
    };
  }, [load, loadSuggestions]);

  const coreDocumentId = core?.document.id;
  const coreModified = core?.document.modified;
  useEffect(() => {
    if (coreDocumentId !== documentId || !coreModified) return undefined;
    let active = true;
    const generation = extractionGeneration.current;
    setLoadingSavedCheck(true);
    setSavedCheckLoadFailed(false);
    setSavedCheckNotice('');
    setCheckExtraction(null);
    void endpoints.intake.savedCheckExtraction(documentId).then(({ result, stale }) => {
      if (!active || generation !== extractionGeneration.current) return;
      hasSavedCheck.current = Boolean(result || stale);
      if (stale || (result && result.source_modified !== coreModified)) {
        setSavedCheckNotice('Saved batch check suggestions are stale because the document changed. Run extraction again to review current suggestions.');
      } else if (result && result.document_id === documentId) {
        setCheckExtraction(result);
        setSavedCheckNotice('');
      }
    }).catch((loadError: unknown) => {
      if (active && generation === extractionGeneration.current) {
        setSavedCheckLoadFailed(true);
        setSavedCheckNotice(`Could not load saved batch check suggestions: ${errorMessage(loadError)}`);
      }
    }).finally(() => {
      if (active) setLoadingSavedCheck(false);
    });
    return () => { active = false; };
  }, [coreDocumentId, coreModified, documentId, savedCheckRetry]);

  const dirty = Boolean(metadata && baseline && JSON.stringify(metadata) !== JSON.stringify(baseline));
  useEffect(() => {
    onDirtyChange(dirty || Boolean(busy));
  }, [busy, dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useEffect(() => {
    if (busy !== 'check-extraction') return;
    const started = Date.now();
    setElapsedSeconds(0);
    const timer = window.setInterval(() => setElapsedSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [busy]);

  const extractCheck = async () => {
    if (!core) return;
    const generation = ++extractionGeneration.current;
    setConfirmExtraction(false);
    setBusy('check-extraction');
    setCheckError('');
    setCheckDiagnostics(null);
    setCheckProgress({ stage: 'connecting', message: 'Connecting to OWL to start check extraction.' });
    setCheckExtraction(null);
    setSavedCheckNotice('');
    const controller = new AbortController();
    extractionController.current = controller;
    try {
      const progress = (progress: CheckExtractionProgress) => {
        if (generation === extractionGeneration.current) setCheckProgress(progress);
      };
      const result = hasSavedCheck.current
        ? await endpoints.intake.extractCheck(documentId, core.document.modified, progress, controller.signal, true)
        : await endpoints.intake.extractCheck(documentId, core.document.modified, progress, controller.signal);
      if (generation !== extractionGeneration.current) return;
      if (result.document_id !== documentId || result.source_modified !== core.document.modified) {
        throw new Error('The check extraction does not match this document. Reload and try again.');
      }
      setCheckExtraction(result);
    } catch (extractionError) {
      if (generation === extractionGeneration.current) {
        setCheckError(errorMessage(extractionError));
        if (extractionError instanceof CheckExtractionFailure) {
          setCheckDiagnostics({ ...extractionError.diagnostics, code: extractionError.code });
        }
      }
    } finally {
      if (generation === extractionGeneration.current) {
        setBusy('');
        setCheckProgress(null);
        extractionController.current = null;
      }
    }
  };

  const requestCheckExtraction = () => {
    if (trustedCheckExtractionRoute) {
      void extractCheck();
      return;
    }
    setTrustCheckExtractionRouteOnConfirm(false);
    setConfirmExtraction(true);
  };

  const confirmCheckExtraction = () => {
    if (trustCheckExtractionRouteOnConfirm) {
      window.localStorage.setItem(CHECK_EXTRACTION_TRUST_STORAGE_KEY, 'true');
      setTrustedCheckExtractionRoute(true);
    }
    void extractCheck();
  };

  const checkMetadata = async (check: MetadataCheck) => {
    setMetadataCheckFeedback(null);
    if (check === 'paperless') {
      setBusy('refresh');
      try {
        if (await loadSuggestions(true)) {
          const result = await endpoints.intake.changeSuggestionDismissals(documentId, { clear: true });
          if (activeDocumentId.current !== documentId) return;
          setDismissedSuggestions(result.dismissed_suggestions);
          setUndoDismissal([]);
          setMetadataCheckFeedback({
            text: 'Paperless metadata checked. Review suggestions below; no metadata changes were saved.',
            error: false,
          });
        }
      } catch (dismissError) {
        if (activeDocumentId.current === documentId) {
          setDismissalError(`Suggestions were checked, but dismissed suggestions could not be reset: ${errorMessage(dismissError)}`);
        }
      } finally {
        if (activeDocumentId.current === documentId) setBusy('');
      }
      return;
    }
    if (!core || dirty) {
      setMetadataCheckFeedback({
        text: 'Metadata was not re-checked. Save or discard metadata changes before running OWL AI.',
        error: true,
      });
      return;
    }
    setBusy('refresh');
    setCheckExtraction(null);
    setCheckError('');
    setMessage('');
    let analysisRefreshed = false;
    try {
      const response = await endpoints.intake.refresh(documentId, core.document.modified, check === 'both') as {
        core: IntakeCore;
        suggestions?: Suggestion[];
        suggestion_sources?: Record<string, { available: boolean; error?: string | null }>;
      };
      if (activeDocumentId.current !== documentId) return;
      analysisRefreshed = true;
      setCore(response.core);
      setMetadata(initialMetadata(response.core));
      setBaseline(initialMetadata(response.core, true));
      setAccountClass(response.core.document.review_fields?.find(
        (field) => field.field_key === 'account_identifier',
      )?.identifier_class || 'service_account');
      if (response.suggestions && response.suggestion_sources) {
        setSuggestions(response.suggestions);
        setSources(response.suggestion_sources);
        setCached(false);
        setSuggestionsAvailable(true);
        setSuggestionsStale(false);
        setSuggestionError('');
      } else if (suggestionsAvailable && response.core.document.modified !== core.document.modified) {
        await loadSuggestions();
      }
      const dismissalResult = await endpoints.intake.changeSuggestionDismissals(documentId, { clear: true });
      if (activeDocumentId.current !== documentId) return;
      setDismissedSuggestions(dismissalResult.dismissed_suggestions);
      setUndoDismissal([]);
      setDismissalError('');
      const nextMetadata = initialMetadata(response.core);
      setMetadataCheckFeedback({
        text: JSON.stringify(nextMetadata) === JSON.stringify(initialMetadata(response.core, true))
          ? 'Metadata analysis refreshed. No pending metadata changes.'
          : 'Metadata analysis refreshed. Review and save or discard the pending metadata changes.',
        error: false,
      });
      onSaved();
    } catch (refreshError) {
      if (activeDocumentId.current === documentId) {
        setMetadataCheckFeedback({
          text: analysisRefreshed
            ? `Metadata was checked, but dismissed suggestions could not be reset: ${errorMessage(refreshError)}`
            : `Could not check metadata: ${errorMessage(refreshError)}`,
          error: true,
        });
      }
    } finally {
      if (activeDocumentId.current === documentId) setBusy('');
    }
  };

  const createTaxonomy = async (kind: TaxonomyKind, name: string) => {
    setBusy('creating-taxonomy');
    setToast(null);
    try {
      const response = await endpoints.intake.createTaxonomy(kind, name) as { value: TaxonomyValue };
      const key = kind === 'tag' ? 'tags' : `${kind}s` as keyof IntakeCore['taxonomies'];
      setCore((current) => current ? {
        ...current,
        taxonomies: { ...current.taxonomies, [key]: [...current.taxonomies[key], response.value] },
      } : current);
      setMetadata((current) => current ? {
        ...current,
        [kind === 'tag' ? 'tags' : kind]: kind === 'tag'
          ? [...current.tags, String(response.value.id)] : String(response.value.id),
      } : current);
      setToast({ message: `${response.value.name} created.`, tone: 'success' });
    } catch (createError) {
      setToast({ message: `Could not create value: ${errorMessage(createError)}`, tone: 'error' });
    } finally {
      setBusy('');
    }
  };

  const applySuggestion = async (suggestion: Suggestion) => {
    if (suggestion.create && suggestion.id == null) {
      await createTaxonomy(suggestion.field === 'tags' ? 'tag' : suggestion.field as TaxonomyKind, suggestion.name);
      return;
    }
    setMetadata((current) => current ? applyMetadataSuggestion(current, suggestion) : current);
  };

  const changeDismissals = async (keys: string[], undo = false) => {
    const changed = undo ? keys : keys.filter((key) => !dismissedSuggestions.includes(key));
    if (!changed.length) return;
    setBusy('suggestion-dismiss');
    setDismissalError('');
    try {
      const result = await endpoints.intake.changeSuggestionDismissals(
        documentId, undo ? { remove: changed } : { add: changed },
      );
      if (activeDocumentId.current !== documentId) return;
      setDismissedSuggestions(result.dismissed_suggestions);
      setUndoDismissal(undo ? [] : result.added_suggestions);
    } catch (dismissError) {
      if (activeDocumentId.current === documentId) {
        setDismissalError(`Could not ${undo ? 'undo dismissal' : 'dismiss suggestions'}: ${errorMessage(dismissError)}`);
      }
    } finally {
      if (activeDocumentId.current === documentId) setBusy('');
    }
  };

  const performSave = async (payload: IntakeSavePayload) => {
    setBusy('save');
    setMessage('');
    setSaveError('');
    setToast(null);
    setMetadataCheckFeedback(null);
    try {
      const response = await endpoints.intake.saveDocument(documentId, payload) as {
        warnings?: Array<{ message: string }>;
      };
      setConflict(null);
      setCheckExtraction(null);
      const savedMessage = response.warnings?.length
        ? `Changes saved. ${response.warnings.map((warning) => warning.message).join(' ')}${saveAndNext.current ? ' Review the warnings before moving to the next document.' : ''}`
        : 'Changes saved.';
      setMessage(response.warnings?.length ? savedMessage : '');
      setToast(response.warnings?.length
        ? { message: 'Changes saved with warnings. Review the details below.', tone: 'warning' }
        : { message: savedMessage, tone: 'success' });
      const loaded = await load();
      if (!loaded) setMessage(savedMessage);
      await loadSuggestions();
      onSaved();
      if (loaded && saveAndNext.current && !response.warnings?.length) onSaveAndNext?.();
    } catch (saveError) {
      const details = sourceConflictDetails(saveError);
      if (details) {
        setConflict({
          details,
          payload,
          choices: Object.fromEntries(details.conflicts.map((item) => [item.field, 'paperless' as const])),
        });
      } else {
        const text = `Could not save changes: ${errorMessage(saveError)} Your edits remain in the form; review the error before trying again.`;
        setSaveError(text);
        setToast({ message: text, tone: 'error' });
      }
    } finally {
      setBusy('');
    }
  };

  const save = (advance = false) => {
    if (!core || !metadata || !baseline) return;
    saveAndNext.current = advance;
    try {
      void performSave({
        expected_modified: core.document.modified,
        ...sparseMetadataPatch(metadata, baseline, core, accountClass),
        disposition: 'save',
        action_versions: {},
        initiated_by: 'owl-document-details',
      });
    } catch (validationError) {
      setMessage('');
      const text = `Could not save changes: ${errorMessage(validationError)} Your edits remain in the form; review the error before trying again.`;
      setSaveError(text);
      setToast({ message: text, tone: 'error' });
    }
  };

  const resolveConflict = () => {
    if (!conflict) return;
    let metadataPatch = conflict.payload.metadata;
    let basePatch = conflict.payload.base_metadata;
    for (const item of conflict.details.conflicts) {
      if (conflict.choices[item.field] === 'paperless') {
        metadataPatch = omitConflictField(metadataPatch, item.field);
        basePatch = omitConflictField(basePatch, item.field);
      }
    }
    void performSave({
      ...conflict.payload,
      expected_modified: conflict.details.current_modified,
      metadata: metadataPatch,
      base_metadata: basePatch,
    });
  };

  if (loading || layoutLoading) return <SkeletonLoader variant="detail-panel" />;
  if (error || !core || !metadata) {
    return <ErrorState message={`${message ? `${message} ` : ''}Document details unavailable: ${error}`} onRetry={() => void load()} />;
  }
  const pendingRecoveredFields = (core.document.review_fields || []).filter((field) =>
    field.recovered_from_document && metadata.customFields[String(field.field)] !== baseline?.customFields[String(field.field)],
  );
  const reviewIds = new Set((core.document.review_fields || []).map((field) => field.field));
  const additionalFields: ReviewField[] = (core.document.custom_fields || [])
    .filter((field) => !reviewIds.has(field.field) && field.value != null && field.value !== ''
      && (!Array.isArray(field.value) || field.value.length > 0))
    .map((field) => {
      const definition = core.taxonomies.custom_fields.find((item) => item.id === field.field);
      const option = definition?.extra_data?.select_options?.find((item) => String(item.id) === String(field.value));
      return {
        field: field.field,
        name: definition?.name || `Field #${field.field}`,
        value: option?.label ?? field.value,
        data_type: definition?.data_type,
        editable: false,
        audit: false,
      };
    });
  return (
    <div className="document-workspace-metadata-tab">
      {layoutError ? <p role="alert">Could not load the detail layout: {layoutError}. Showing the built-in layout.{' '}
        <button type="button" onClick={() => setLayoutRetry((value) => value + 1)}>Retry layout</button>
      </p> : null}
      <div className="workspace-panel-heading">
        <div>
          <h3 className="check-details-heading">
            Check details
            <TooltipProvider>
              <Tooltip label="Suggestions come from the first page. A check copy does not prove payment cleared or complete an action.">
                <button type="button" className="related-help" aria-label="About check details">
                  <CircleHelp size={16} />
                </button>
              </Tooltip>
            </TooltipProvider>
          </h3>
        </div>
        <Button disabled={Boolean(busy) || loadingSavedCheck || savedCheckLoadFailed} onClick={requestCheckExtraction}>
          <ScanLine size={16} aria-hidden="true" className={busy === 'check-extraction' ? 'intake-spin' : undefined} />
          {busy === 'check-extraction' ? 'Extracting check details…' : 'Extract check details'}
        </Button>
      </div>
      {busy === 'check-extraction' ? (
        <div role="status">
          <p>{checkProgress?.message} <span aria-hidden="true">{elapsedSeconds}s elapsed.</span></p>
        </div>
      ) : null}
      {checkError ? (
        <div className="intake-inline-error document-check-extraction-error" role="alert">
          <p><strong>Check extraction did not finish.</strong> {checkError}</p>
          {checkDiagnostics ? <details>
            <summary>Diagnostic details</summary>
            <dl>
              {checkDiagnostics.code ? <div><dt>Error code</dt><dd>{checkDiagnostics.code}</dd></div> : null}
              {checkDiagnostics.reference ? <div><dt>OWL log reference</dt><dd>{checkDiagnostics.reference}</dd></div> : null}
              {checkDiagnostics.model ? <div><dt>Model</dt><dd>{checkDiagnostics.model}</dd></div> : null}
              {checkDiagnostics.gateway ? <div><dt>Gateway</dt><dd>{checkDiagnostics.gateway}</dd></div> : null}
              {checkDiagnostics.upstream_status ? <div><dt>Gateway HTTP status</dt><dd>{checkDiagnostics.upstream_status}</dd></div> : null}
              {checkDiagnostics.upstream_request_id ? <div><dt>Gateway request ID</dt><dd>{checkDiagnostics.upstream_request_id}</dd></div> : null}
            </dl>
          </details> : null}
          <Button disabled={Boolean(busy) || loadingSavedCheck || savedCheckLoadFailed} onClick={requestCheckExtraction}>Try extraction again</Button>
        </div>
      ) : null}
      {savedCheckNotice ? <p role={savedCheckLoadFailed ? 'alert' : 'status'}>{savedCheckNotice}{' '}
        {savedCheckLoadFailed ? <Button onClick={() => setSavedCheckRetry((value) => value + 1)}>Retry saved suggestions</Button> : null}
      </p> : null}
      {checkExtraction?.direction === 'unknown' ? (
        <p className="intake-inline-state" role="status">Check direction unknown. Verify the payee.</p>
      ) : null}
      {checkExtraction?.warnings.map((warning) => (
        <p className="intake-inline-state" role="status" key={warning}>{warning}</p>
      ))}
      {dismissalError ? <p role="alert" className="intake-inline-error">{dismissalError}</p> : null}
      {undoDismissal.length ? <p role="status">Suggestions dismissed. Stored values were not changed.{' '}
        <button type="button" disabled={Boolean(busy)} onClick={() => void changeDismissals(undoDismissal, true)}>Undo</button>
      </p> : null}
      <DocumentDetailsFields
        core={{ ...core, write_enabled: core.write_enabled && !busy }} metadata={metadata} setMetadata={setMetadata}
        detailLayout={detailLayout} additionalFields={additionalFields}
        draftReset={draftReset}
        accountIdentifierClass={accountClass} setAccountIdentifierClass={setAccountClass}
        recognizedCorrespondent={checkExtraction?.recognized_correspondent}
        checkDirection={checkExtraction?.direction}
        suggestions={[...suggestions, ...(checkExtraction?.suggestions || [])]} suggestionSources={sources} suggestionsCached={cached}
        suggestionsAvailable={suggestionsAvailable} suggestionsStale={suggestionsStale}
        loadingSuggestions={loadingSuggestions} suggestionError={suggestionError} busyKey={busy}
        dismissedSuggestions={dismissedSuggestions}
        dismissalDisabled={loadingSuggestions || loadingSavedCheck || savedCheckLoadFailed || Boolean(suggestionError) || Boolean(busy)}
        onDismissSuggestions={(keys) => void changeDismissals(keys)}
        metadataCheckNotice={<>
          {pendingRecoveredFields.length ? <p role="status">
            Recovered from document text, not yet saved: {pendingRecoveredFields.map((field) => field.name).join(', ')}.
            {' '}Review and save these values, or discard changes, before running OWL AI.
          </p> : null}
          {metadataCheckFeedback ? <p role={metadataCheckFeedback.error ? 'alert' : 'status'}
            className={metadataCheckFeedback.error ? 'intake-inline-error' : 'intake-inline-state'}>
            {metadataCheckFeedback.text}
          </p> : null}
        </>}
        createTaxonomy={createTaxonomy} applySuggestion={applySuggestion} onRefreshSuggestions={(check) => void checkMetadata(check)}
      />
      {message ? <p role="status">{message}</p> : null}
      {saveError ? <p className="intake-inline-error">{saveError}</p> : null}
      {toast ? (
        <Toast message={toast.message} tone={toast.tone} onDismiss={() => setToast(null)} />
      ) : null}
      {!core.write_enabled ? <p>Paperless writes are disabled.</p> : null}
      <div className="intake-footer-actions">
        <Button disabled={!dirty || Boolean(busy)} onClick={() => {
          setMetadata(initialMetadata(core, true));
          setDraftReset((value) => value + 1);
          setConflict(null);
          setMessage('');
          setSaveError('');
          setToast(null);
          setMetadataCheckFeedback(null);
        }}>Discard changes</Button>
        {onSaveAndNext ? <SaveSplitButton variant="primary"
          disabled={!dirty || !core.write_enabled || Boolean(busy)}
          saving={busy === 'save'}
          canNext={canSaveAndNext}
          onSave={(choice) => save(choice === 'next')}
        /> : <Button variant="primary" disabled={!dirty || !core.write_enabled || Boolean(busy)}
          aria-busy={busy === 'save'} onClick={() => save()}>
          {busy === 'save' ? 'Saving…' : 'Save changes'}
        </Button>}
      </div>
      {confirmExtraction ? (
        <Modal title="Extract check details" onClose={() => setConfirmExtraction(false)} footer={(
          <>
            <Button onClick={() => {
              setConfirmExtraction(false);
              setTrustCheckExtractionRouteOnConfirm(false);
            }}>Cancel</Button>
            <Button variant="primary" onClick={confirmCheckExtraction}>Send first page to AI</Button>
          </>
        )}>
          <p>This sends the saved document&apos;s first-page image, including any sensitive information visible on it,
            to OWL&apos;s configured AI gateway and its model provider. Only use a route you trust.</p>
          {hasSavedCheck.current ? <p>This replaces the saved batch suggestions for this document.</p> : null}
          <p>Use a page containing one check. Results are suggestions only: nothing is saved to Paperless,
            no payment is confirmed, and no action is completed.</p>
          <p>Suggested title format: Payee - Check #1234.</p>
          <label>
            <input
              type="checkbox"
              checked={trustCheckExtractionRouteOnConfirm}
              onChange={(event) => setTrustCheckExtractionRouteOnConfirm(event.currentTarget.checked)}
            />
            Don&apos;t show this warning again on this device
          </label>
        </Modal>
      ) : null}
      {conflict ? (
        <Modal title="Paperless changed while you were reviewing" onClose={() => setConflict(null)} footer={(
          <>
            <Button disabled={Boolean(busy)} onClick={() => setConflict(null)}>Continue editing</Button>
            <Button variant="primary" disabled={Boolean(busy)} onClick={resolveConflict}>Resolve &amp; save</Button>
          </>
        )}>
          <div className="intake-conflict-dialog">
            <p>{conflict.details.conflicts.length
              ? 'Choose the value to keep for each field changed in both places. Unrelated Paperless edits will be preserved.'
              : 'Paperless changed, but not in the fields you edited. Your changes can be applied without replacing the newer Paperless values.'}</p>
            {conflict.details.conflicts.map((item) => (
              <fieldset className="intake-conflict-field" key={item.field}>
                <legend>{item.label}</legend>
                <div className="intake-conflict-history"><span>When opened</span><strong>{formatConflictValue(item.field, item.loaded_value, core)}</strong></div>
                {(['paperless', 'owl'] as const).map((choice) => (
                  <label className={`intake-conflict-choice${conflict.choices[item.field] === choice ? ' selected' : ''}`} key={choice}>
                    <input type="radio" name={`conflict-${item.field}`} checked={conflict.choices[item.field] === choice}
                      onChange={() => setConflict((current) => current ? { ...current, choices: { ...current.choices, [item.field]: choice } } : current)} />
                    <span><strong>{choice === 'paperless' ? 'Keep Paperless' : 'Apply OWL'}</strong></span>
                    <b>{formatConflictValue(item.field, choice === 'paperless' ? item.paperless_value : item.owl_value, core)}</b>
                  </label>
                ))}
              </fieldset>
            ))}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
