import { useCallback, useEffect, useState } from 'react';
import { Button, ErrorState, Modal, SkeletonLoader } from '../ui';
import { endpoints } from '../../lib/api';
import type { AccountIdentifierClass } from '../../lib/accountIdentifier';
import DocumentDetailsFields, { type MetadataCheck } from './DocumentDetailsFields';
import {
  errorMessage, formatConflictValue, initialMetadata, omitConflictField,
  sourceConflictDetails, sparseMetadataPatch,
  type IntakeCore, type IntakeSavePayload, type MetadataDraft, type PendingWriteConflict,
  type Suggestion, type TaxonomyKind, type TaxonomyValue,
} from './documentDetailsModel';

export default function DocumentDetailsEditor({
  documentId,
  onDirtyChange,
  onSaved,
}: {
  documentId: number;
  onDirtyChange: (dirty: boolean) => void;
  onSaved: () => void;
}) {
  const [core, setCore] = useState<IntakeCore | null>(null);
  const [metadata, setMetadata] = useState<MetadataDraft | null>(null);
  const [baseline, setBaseline] = useState<MetadataDraft | null>(null);
  const [accountClass, setAccountClass] = useState<AccountIdentifierClass>('service_account');
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [sources, setSources] = useState<Record<string, { available: boolean; error?: string | null }>>({});
  const [cached, setCached] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingSuggestions, setLoadingSuggestions] = useState(true);
  const [error, setError] = useState('');
  const [suggestionError, setSuggestionError] = useState('');
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [conflict, setConflict] = useState<PendingWriteConflict | null>(null);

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
    } catch (loadError) {
      setError(errorMessage(loadError));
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
        suggestion_sources: Record<string, { available: boolean; error?: string | null }>;
        cached: boolean;
      };
      setSuggestions(result.suggestions);
      setSources(result.suggestion_sources);
      setCached(result.cached);
    } catch (suggestionsError) {
      setSuggestionError(errorMessage(suggestionsError));
    } finally {
      setLoadingSuggestions(false);
    }
  }, [documentId]);

  useEffect(() => {
    void load();
    void loadSuggestions();
  }, [load, loadSuggestions]);

  const dirty = Boolean(metadata && baseline && JSON.stringify(metadata) !== JSON.stringify(baseline));
  useEffect(() => {
    onDirtyChange(dirty || Boolean(busy));
  }, [busy, dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const checkMetadata = async (check: MetadataCheck) => {
    if (check === 'paperless') {
      await loadSuggestions(true);
      return;
    }
    if (!core || dirty) {
      setMessage('Save or discard metadata changes before running OWL AI.');
      return;
    }
    setBusy('refresh');
    setMessage('');
    try {
      const response = await endpoints.intake.refresh(documentId, core.document.modified, check === 'both') as {
        core: IntakeCore;
        suggestions?: Suggestion[];
        suggestion_sources?: Record<string, { available: boolean; error?: string | null }>;
      };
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
        setSuggestionError('');
      }
      setMessage('Metadata analysis refreshed.');
      onSaved();
    } catch (refreshError) {
      setMessage(`Could not check metadata: ${errorMessage(refreshError)}`);
    } finally {
      setBusy('');
    }
  };

  const createTaxonomy = async (kind: TaxonomyKind, name: string) => {
    setBusy('creating-taxonomy');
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
      setMessage(`${response.value.name} created.`);
    } catch (createError) {
      setMessage(`Could not create value: ${errorMessage(createError)}`);
    } finally {
      setBusy('');
    }
  };

  const applySuggestion = async (suggestion: Suggestion) => {
    if (suggestion.create && suggestion.id == null) {
      await createTaxonomy(suggestion.field === 'tags' ? 'tag' : suggestion.field as TaxonomyKind, suggestion.name);
      return;
    }
    setMetadata((current) => current ? {
      ...current,
      [suggestion.field]: suggestion.field === 'tags'
        ? Array.from(new Set([...current.tags, String(suggestion.id)]))
        : suggestion.id != null ? String(suggestion.id) : suggestion.value || suggestion.name,
    } : current);
  };

  const performSave = async (payload: IntakeSavePayload) => {
    setBusy('save');
    setMessage('');
    try {
      const response = await endpoints.intake.saveDocument(documentId, payload) as {
        warnings?: Array<{ message: string }>;
      };
      setConflict(null);
      setMessage(response.warnings?.length
        ? `Changes saved. ${response.warnings.map((warning) => warning.message).join(' ')}`
        : 'Changes saved.');
      await load();
      onSaved();
    } catch (saveError) {
      const details = sourceConflictDetails(saveError);
      if (details) {
        setConflict({
          details,
          payload,
          choices: Object.fromEntries(details.conflicts.map((item) => [item.field, 'paperless' as const])),
        });
      } else {
        setMessage(`Could not save changes: ${errorMessage(saveError)}`);
      }
    } finally {
      setBusy('');
    }
  };

  const save = () => {
    if (!core || !metadata || !baseline) return;
    try {
      void performSave({
        expected_modified: core.document.modified,
        ...sparseMetadataPatch(metadata, baseline, core, accountClass),
        disposition: 'save',
        action_versions: {},
        initiated_by: 'owl-document-details',
      });
    } catch (validationError) {
      setMessage(errorMessage(validationError));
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

  if (loading) return <SkeletonLoader variant="detail-panel" />;
  if (error || !core || !metadata) {
    return <ErrorState message={`${message ? `${message} ` : ''}Document details unavailable: ${error}`} onRetry={() => void load()} />;
  }
  return (
    <div className="document-workspace-metadata-tab">
      <DocumentDetailsFields
        core={{ ...core, write_enabled: core.write_enabled && !busy }} metadata={metadata} setMetadata={setMetadata}
        accountIdentifierClass={accountClass} setAccountIdentifierClass={setAccountClass}
        suggestions={suggestions} suggestionSources={sources} suggestionsCached={cached}
        loadingSuggestions={loadingSuggestions} suggestionError={suggestionError} busyKey={busy ? 'suggestion-busy' : ''}
        createTaxonomy={createTaxonomy} applySuggestion={applySuggestion} onRefreshSuggestions={(check) => void checkMetadata(check)}
      />
      {message ? <p role="status">{message}</p> : null}
      {!core.write_enabled ? <p>Paperless writes are disabled.</p> : null}
      <div className="intake-footer-actions">
        <Button disabled={!dirty || Boolean(busy)} onClick={() => {
          setMetadata(initialMetadata(core, true));
          setConflict(null);
          setMessage('');
        }}>Discard changes</Button>
        <Button variant="primary" disabled={!dirty || !core.write_enabled || Boolean(busy)} onClick={save}>
          Save changes
        </Button>
      </div>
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
