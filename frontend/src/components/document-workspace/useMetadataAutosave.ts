import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, endpoints } from '../../lib/api';
import { ACCOUNT_IDENTIFIER_CLASSES, type AccountIdentifierClass } from '../../lib/accountIdentifier';
import {
  initialMetadata, sourceConflictDetails, sparseMetadataPatch,
  type ConflictChoice, type IntakeCore, type IntakeSavePayload, type MetadataDraft, type SourceConflictDetails,
} from './documentDetailsModel';

type Status = 'idle' | 'ready' | 'saving' | 'error' | 'conflict';
type Field = string;
type SaveResult = { document: { modified: string }; warnings?: Array<{ message: string }>; filed?: boolean };
type Batch = {
  before: MetadataDraft;
  sent: MetadataDraft;
  fields: Field[];
  payload: IntakeSavePayload;
  undo: boolean;
  versions?: Record<Field, number>;
};

/** Contains sensitive metadata. Persist only with an explicit, visible recovery policy. */
export interface MetadataAutosaveSnapshot {
  version: 1;
  documentId: number;
  draft: MetadataDraft;
  displayedBaseline: MetadataDraft;
  storedBaseline: MetadataDraft;
  expectedModified: string;
  lastSavedModified: string;
  identifierClass: AccountIdentifierClass;
  uncertain: Batch | null;
  lastSaved: Batch | null;
  pendingUndo: Batch | null;
  versions?: Record<Field, number>;
  conflict?: SourceConflictDetails | null;
  conflictVersions?: Record<Field, number>;
  postSaveWarning?: string;
}

type Options = {
  debounceMs?: number;
  beforeDispatch: (snapshot: MetadataAutosaveSnapshot) => void;
  getSuggestionSelections?: () => NonNullable<IntakeSavePayload['suggestion_selections']>;
  onSaved?: (result: SaveResult | null, payload: IntakeSavePayload) => void;
};
type Session = {
  active: boolean;
  core: IntakeCore;
  draft: MetadataDraft;
  displayed: MetadataDraft;
  stored: MetadataDraft;
  expected: string;
  lastSavedModified: string;
  identifierClass: AccountIdentifierClass;
  running: boolean;
  uncertain: Batch | null;
  lastSaved: Batch | null;
  undo: Batch | null;
  recovering: boolean;
  externalTagDuringSave: boolean;
  status: Status;
  error: string;
  conflict: SourceConflictDetails | null;
  postSaveWarning: string;
  versions: Record<Field, number>;
  conflictVersions: Record<Field, number>;
  timer: ReturnType<typeof setTimeout> | null;
};

const copy = <T,>(value: T): T => structuredClone(value);
const keys = (a: MetadataDraft, b: MetadataDraft): Field[] => [
  'title', 'created', 'correspondent', 'document_type', 'storage_path', 'tags',
  ...Array.from(new Set([...Object.keys(a.customFields), ...Object.keys(b.customFields)]), (id) => `custom_fields.${id}`),
];
const get = (draft: MetadataDraft, field: Field): string | string[] =>
  field.startsWith('custom_fields.') ? draft.customFields[field.slice(14)] ?? ''
    : draft[field as Exclude<keyof MetadataDraft, 'customFields'>];
function put(draft: MetadataDraft, field: Field, value: string | string[]) {
  if (field.startsWith('custom_fields.')) draft.customFields[field.slice(14)] = value as string;
  else (draft as unknown as Record<string, string | string[]>)[field] = copy(value);
}
const equal = (a: string | string[], b: string | string[]) => Array.isArray(a) && Array.isArray(b)
  ? JSON.stringify([...a].sort()) === JSON.stringify([...b].sort()) : a === b;
const changed = (a: MetadataDraft, b: MetadataDraft) => keys(a, b).filter((key) => !equal(get(a, key), get(b, key)));
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Metadata could not be saved.';
const addWarning = (current: string, warning: string) => current.includes(warning) ? current : [current, warning].filter(Boolean).join(' ');
const conflictText = 'Metadata changed elsewhere. Review the conflict before continuing.';
const uncertainText = 'The previous request may still complete after a read. Its completion cannot be proven; further writes are blocked. Preserve the recovery snapshot.';
const disabledText = 'Metadata writes are disabled. Your draft has not been saved.';
const conflictValue = (field: Field, value: unknown): string | string[] => {
  if (field === 'tags') return Array.isArray(value) ? value.map(String) : [];
  if (value == null) return '';
  if (Array.isArray(value)) return value.join(', ');
  const text = String(value);
  return field === 'created' ? text.slice(0, 10) : text;
};
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (value: string): boolean => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
const validField = (field: unknown): field is string => typeof field === 'string'
  && (['title', 'created', 'correspondent', 'document_type', 'storage_path', 'tags'].includes(field)
    || (field.startsWith('custom_fields.') && validId(field.slice(14))));
const validDraft = (value: unknown): value is MetadataDraft => record(value)
  && ['title', 'created', 'correspondent', 'document_type', 'storage_path'].every((key) => typeof value[key] === 'string')
  && ['correspondent', 'document_type', 'storage_path'].every((key) => value[key] === '' || validId(value[key] as string))
  && (value.created === '' || (typeof value.created === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.created)
    && !Number.isNaN(Date.parse(`${value.created}T00:00:00Z`))
    && new Date(`${value.created}T00:00:00Z`).toISOString().slice(0, 10) === value.created))
  && Array.isArray(value.tags) && value.tags.every((tag) => typeof tag === 'string' && validId(tag))
  && record(value.customFields) && Object.entries(value.customFields).every(([key, item]) => validId(key) && typeof item === 'string');
const validVersions = (value: unknown): boolean => record(value) && Object.entries(value)
  .every(([field, version]) => validField(field) && Number.isSafeInteger(version) && (version as number) >= 0);
const validBatch = (value: unknown): boolean => value === null || (record(value)
  && validDraft(value.before) && validDraft(value.sent) && Array.isArray(value.fields)
  && value.fields.length > 0 && value.fields.every(validField) && new Set(value.fields).size === value.fields.length
  && typeof value.undo === 'boolean' && (value.versions === undefined || validVersions(value.versions))
  && record(value.payload) && typeof value.payload.expected_modified === 'string'
  && record(value.payload.metadata) && record(value.payload.base_metadata)
  && value.payload.disposition === 'save');
const validConflict = (value: unknown): boolean => value === undefined || value === null || (record(value)
  && value.code === 'source_revision_conflict' && typeof value.message === 'string'
  && typeof value.expected_modified === 'string' && typeof value.current_modified === 'string'
  && Array.isArray(value.conflicts) && value.conflicts.every((item) => record(item)
    && validField(item.field) && typeof item.label === 'string'
    && 'loaded_value' in item && 'paperless_value' in item && 'owl_value' in item));
function validateSnapshot(value: unknown, documentId: number): asserts value is MetadataAutosaveSnapshot {
  if (!record(value) || value.version !== 1 || value.documentId !== documentId
    || !validDraft(value.draft) || !validDraft(value.displayedBaseline) || !validDraft(value.storedBaseline)
    || typeof value.expectedModified !== 'string' || !value.expectedModified
    || typeof value.lastSavedModified !== 'string' || !value.lastSavedModified
    || !ACCOUNT_IDENTIFIER_CLASSES.some(({ value: identifier }) => identifier === value.identifierClass)
    || !validBatch(value.uncertain) || !validBatch(value.lastSaved) || !validBatch(value.pendingUndo)
    || (value.versions !== undefined && !validVersions(value.versions))
    || (value.conflictVersions !== undefined && !validVersions(value.conflictVersions))
    || (value.postSaveWarning !== undefined && typeof value.postSaveWarning !== 'string')
    || !validConflict(value.conflict)) {
    throw new Error('Invalid or mismatched metadata recovery snapshot.');
  }
}
function validateFreshCore(previous: IntakeCore, current: IntakeCore) {
  if (!current?.document || current.document.id !== previous.document.id
    || typeof current.document.modified !== 'string' || !current.document.modified
    || typeof current.document.title !== 'string' || typeof current.write_enabled !== 'boolean'
    || !current.taxonomies || !Array.isArray(current.taxonomies.custom_fields)) {
    throw new Error('The refreshed document is incomplete; the draft remains unsaved.');
  }
  const fields = current.document.review_fields ?? [];
  if (!Array.isArray(fields) || (previous.document.review_fields ?? []).some((field) => field.editable
    && !fields.some((fresh) => fresh.field === field.field && fresh.editable))) {
    throw new Error('The refreshed document is missing editable fields; the draft remains unsaved.');
  }
}

function sessionSnapshot(s: Session): MetadataAutosaveSnapshot {
  return copy({
    version: 1 as const, documentId: s.core.document.id, draft: s.draft, displayedBaseline: s.displayed,
    storedBaseline: s.stored, expectedModified: s.expected, lastSavedModified: s.lastSavedModified,
    identifierClass: s.identifierClass, uncertain: s.uncertain, lastSaved: s.lastSaved, pendingUndo: s.undo,
    versions: s.versions, conflict: s.conflict, conflictVersions: s.conflictVersions, postSaveWarning: s.postSaveWarning,
  });
}

/**
 * The owner must guard initialize/clear/navigation with unsaved and persist
 * snapshot() itself if recovery across unload is wanted; no storage is used.
 * beforeDispatch must synchronously persist the supplied snapshot or throw;
 * it runs before every request and a failure prevents that request.
 * restore() never automatically writes. A failed or restored in-flight
 * request remains blocked: a read cannot prove that a late PATCH has finished.
 *
 * expectedModified is the protected editor revision, not lastSavedModified.
 * Use it with storedBaseline for explicit writes. Filing with this older
 * revision can produce the existing empty-conflict dialog after an autosave;
 * lastSavedModified alone is not safe for filing without a full refresh.
 * resolveConflict accepts choices only for a definitively completed conflict;
 * it refreshes and rebases all editable fields before any subsequent write.
 * onSaved receives the exact sent selections for selective clearing. Callback
 * failures appear in postSaveWarning without changing the saved write state.
 */
export default function useMetadataAutosave(options: Options) {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const ref = useRef<Session | null>(null);
  const unresolved = useRef(new Map<number, Batch>());
  const [state, setState] = useState<{
    draft: MetadataDraft | null; storedBaseline: MetadataDraft | null; expectedModified: string | null; identifierClass: AccountIdentifierClass | null;
    lastSavedModified: string | null; status: Status; error: string; dirty: boolean; unsaved: boolean;
    conflict: SourceConflictDetails | null; canUndo: boolean; postSaveWarning: string;
  }>({ draft: null, storedBaseline: null, expectedModified: null, identifierClass: null, lastSavedModified: null, status: 'idle', error: '', dirty: false, unsaved: false, conflict: null, canUndo: false, postSaveWarning: '' });

  const publish = useCallback((s: Session) => {
    if (!s.active || ref.current !== s) return;
    const dirty = changed(s.draft, s.displayed).length > 0;
    setState({
      draft: copy(s.draft), storedBaseline: copy(s.stored), status: s.status, error: s.error, dirty,
      expectedModified: s.expected, lastSavedModified: s.lastSavedModified,
      identifierClass: s.identifierClass,
      unsaved: dirty || s.running || !!s.uncertain || !!s.undo || s.recovering || s.status === 'conflict',
      conflict: s.conflict, canUndo: !!s.lastSaved && !s.undo,
      postSaveWarning: s.postSaveWarning,
    });
  }, []);

  const deactivate = useCallback(() => {
    const s = ref.current;
    if (s) {
      if (s.uncertain) unresolved.current.set(s.core.document.id, copy(s.uncertain));
      s.active = false;
      if (s.timer) clearTimeout(s.timer);
    }
    ref.current = null;
  }, []);
  useEffect(() => () => deactivate(), [deactivate]);

  const start = useCallback((core: IntakeCore, displayedDraft: MetadataDraft, storedBaseline: MetadataDraft, identifierClass: AccountIdentifierClass) => {
    deactivate();
    const s: Session = {
      active: true, core: copy(core), draft: copy(displayedDraft), displayed: copy(displayedDraft),
      stored: copy(storedBaseline), expected: core.document.modified, lastSavedModified: core.document.modified, identifierClass,
      running: false, uncertain: null, lastSaved: null, undo: null, recovering: false, externalTagDuringSave: false,
      status: core.write_enabled ? 'ready' : 'error', error: core.write_enabled ? '' : disabledText,
      conflict: null, postSaveWarning: '', versions: {}, conflictVersions: {}, timer: null,
    };
    ref.current = s;
    publish(s);
  }, [deactivate, publish]);
  const initialize = useCallback((core: IntakeCore, displayedDraft: MetadataDraft, storedBaseline: MetadataDraft, identifierClass: AccountIdentifierClass) => {
    if (unresolved.current.has(core.document.id)
      || (ref.current?.core.document.id === core.document.id && ref.current.uncertain)) {
      throw new Error(uncertainText);
    }
    start(core, displayedDraft, storedBaseline, identifierClass);
  }, [start]);
  const clear = useCallback(() => {
    deactivate();
    setState({ draft: null, storedBaseline: null, expectedModified: null, identifierClass: null, lastSavedModified: null, status: 'idle', error: '', dirty: false, unsaved: false, conflict: null, canUndo: false, postSaveWarning: '' });
  }, [deactivate]);

  const flushRef = useRef<(s: Session) => Promise<void>>(async () => {});
  const schedule = useCallback((s: Session) => {
    if (s.timer) clearTimeout(s.timer);
    if (!s.active || !s.core.write_enabled || s.running || s.uncertain || s.status === 'conflict' || s.status === 'error') return;
    s.timer = setTimeout(() => { s.timer = null; void flushRef.current(s); }, optionsRef.current.debounceMs ?? 500);
  }, []);

  const acknowledge = useCallback((s: Session, batch: Batch, revision: string) => {
    for (const field of batch.fields) {
      put(s.stored, field, get(batch.sent, field));
      put(s.displayed, field, get(batch.sent, field));
      if (batch.undo && equal(get(s.draft, field), get(batch.before, field))) {
        put(s.draft, field, get(batch.sent, field));
      }
    }
    // Keep the original write precondition: a successful sparse rebase may have
    // incorporated unrelated remote changes that this editor has not observed.
    s.lastSavedModified = revision;
    s.lastSaved = batch.undo ? null : batch;
  }, []);
  const notifySaved = useCallback((s: Session, result: SaveResult, payload: IntakeSavePayload) => {
    const report = (error: unknown) => {
      s.postSaveWarning = addWarning(s.postSaveWarning, `Metadata was saved, but the post-save callback failed: ${errorText(error)}`);
      publish(s);
    };
    try {
      const callbackResult = optionsRef.current.onSaved?.(result, payload);
      void Promise.resolve(callbackResult).catch(report);
    } catch (error) {
      report(error);
    }
  }, [publish]);
  const beforeRequest = useCallback((s: Session) => {
    const callback = optionsRef.current.beforeDispatch;
    if (typeof callback !== 'function') throw new Error('Draft recovery storage is required before sending a request.');
    const snapshot = sessionSnapshot(s);
    const expected = JSON.stringify(snapshot);
    const result: unknown = callback(snapshot);
    if (result && (typeof result === 'object' || typeof result === 'function')
      && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {});
      throw new Error('Draft recovery must be persisted synchronously before sending a request.');
    }
    if (!s.active || ref.current !== s || JSON.stringify(sessionSnapshot(s)) !== expected) {
      throw new Error('The draft changed before the request was sent.');
    }
  }, []);

  flushRef.current = async (s) => {
    if (!s.active || s.running || s.uncertain || s.status === 'conflict' || s.status === 'error') return;
    if (!s.core.write_enabled) { s.status = 'error'; s.error = disabledText; publish(s); return; }
    let batch: Batch;
    const pendingUndo = s.undo;
    try {
      const undo = s.undo;
      const fields = undo ? undo.fields : changed(s.draft, s.displayed);
      if (!fields.length) { s.status = 'ready'; publish(s); return; }
      const editable = new Set((s.core.document.review_fields ?? []).filter((field) => field.editable).map((field) => `custom_fields.${field.field}`));
      if (fields.some((field) => field.startsWith('custom_fields.') && !editable.has(field))) {
        throw new Error('A changed custom field is not editable.');
      }
      if (undo && fields.some((field) => !equal(get(s.stored, field), get(undo.sent, field)))) {
        s.undo = null; s.status = 'conflict'; s.error = 'The saved batch changed before it could be undone.'; publish(s); return;
      }
      const projected = copy(s.stored);
      for (const field of fields) put(projected, field, get(undo ? undo.before : s.draft, field));
      const patches = sparseMetadataPatch(projected, s.stored, s.core, s.identifierClass);
      const actual = Object.keys(patches.metadata).flatMap((key) => key === 'custom_fields'
        ? (patches.metadata.custom_fields ?? []).map((item) => `custom_fields.${item.field}`) : [key]);
      if (!actual.length) {
        for (const field of fields) put(s.displayed, field, get(projected, field));
        s.undo = null; s.status = 'ready'; publish(s); return;
      }
      const selections = optionsRef.current.getSuggestionSelections?.() ?? [];
      batch = {
        before: copy(s.stored), sent: projected, fields: actual, undo: !!undo, versions: copy(s.versions),
        payload: {
          expected_modified: s.expected, ...patches, disposition: 'save', action_versions: {},
          initiated_by: 'owl-intake-review', ...(selections.length ? { suggestion_selections: copy(selections) } : {}),
        },
      };
    } catch (error) {
      s.status = 'error'; s.error = errorText(error); publish(s); return;
    }
    s.running = true;
    s.uncertain = batch;
    s.status = 'saving';
    s.error = '';
    publish(s);
    try {
      beforeRequest(s);
    } catch (error) {
      s.uncertain = null; s.running = false; s.status = 'error';
      s.error = `Draft recovery could not be saved; no request was sent. ${errorText(error)}`;
      publish(s); return;
    }
    if (pendingUndo) s.undo = null;
    let result: SaveResult;
    try {
      result = await endpoints.intake.saveDocument(s.core.document.id, batch.payload) as SaveResult;
      if (!s.active) return;
      if (!result.document?.modified) throw new Error('Save response did not include a document revision.');
    } catch (error) {
      if (!s.active) return;
      s.running = false;
      s.conflict = sourceConflictDetails(error);
      if (s.conflict) {
        s.externalTagDuringSave = false;
        s.conflictVersions = Object.fromEntries((s.conflict?.conflicts ?? []).map(({ field }) => [field, batch.versions?.[field] ?? 0]));
        if (batch.undo) {
          for (const field of batch.fields) {
            if ((s.versions[field] ?? 0) === (batch.versions?.[field] ?? 0)
              && equal(get(s.draft, field), get(batch.before, field))) {
              put(s.draft, field, get(batch.sent, field));
              s.versions[field] = (s.versions[field] ?? 0) + 1;
              if (field in s.conflictVersions) s.conflictVersions[field] = s.versions[field];
            }
          }
        }
        s.uncertain = null; s.status = 'conflict';
      } else {
        if (error instanceof ApiError && (error.status === 422 || error.status === 409)) {
          s.uncertain = null;
          s.externalTagDuringSave = false;
          if (pendingUndo) s.undo = pendingUndo;
        }
        s.status = 'error';
      }
      s.error = errorText(error);
      publish(s);
      return;
    }
    const refreshTags = s.externalTagDuringSave && batch.fields.includes('tags');
    s.externalTagDuringSave = false;
    acknowledge(s, batch, result.document.modified);
    s.uncertain = null; s.running = false;
    s.recovering = refreshTags;
    s.status = refreshTags ? 'error' : 'ready';
    s.error = refreshTags ? 'A tag was saved concurrently. Refresh the saved metadata before continuing.' : '';
    publish(s);
    notifySaved(s, result, batch.payload);
    if (!refreshTags) schedule(s);
  };

  const change = useCallback((update: MetadataDraft | ((draft: MetadataDraft) => MetadataDraft)) => {
    const s = ref.current;
    if (!s) return;
    const next = typeof update === 'function' ? update(copy(s.draft)) : update;
    for (const field of changed(s.draft, next)) s.versions[field] = (s.versions[field] ?? 0) + 1;
    s.draft = copy(next);
    if (s.status === 'error' && s.core.write_enabled && !s.uncertain && !s.recovering) { s.status = 'ready'; s.error = ''; }
    publish(s); schedule(s);
  }, [publish, schedule]);
  const setIdentifierClass = useCallback((value: AccountIdentifierClass) => {
    const s = ref.current;
    if (s) {
      if (s.identifierClass !== value) {
        s.postSaveWarning = addWarning(s.postSaveWarning, 'Paperless does not store the identifier type separately; a type-only change cannot be saved.');
      }
      s.identifierClass = value;
      publish(s);
    }
  }, [publish]);

  const addSavedTag = useCallback((documentId: number, tagId: number) => {
    const s = ref.current;
    if (!s || s.core.document.id !== documentId) return;
    const tag = String(tagId);
    if (s.running && s.uncertain?.fields.includes('tags')) s.externalTagDuringSave = true;
    if (!s.draft.tags.includes(tag)) s.versions.tags = (s.versions.tags ?? 0) + 1;
    for (const draft of [s.draft, s.displayed, s.stored]) {
      if (!draft.tags.includes(tag)) draft.tags.push(tag);
    }
    if (!s.core.document.tags?.includes(tagId)) s.core.document.tags = [...(s.core.document.tags ?? []), tagId];
    publish(s);
  }, [publish]);

  const retry = useCallback(async () => {
    const s = ref.current;
    if (!s || s.running || s.status === 'conflict') return;
    if (s.uncertain) {
      s.status = 'error'; s.error = uncertainText; publish(s); return;
    }
    if (!s.core.write_enabled) { s.status = 'error'; s.error = disabledText; publish(s); return; }
    if (!s.uncertain && !s.recovering) { s.status = 'ready'; s.error = ''; publish(s); schedule(s); return; }
    s.running = true; s.status = 'saving'; s.error = ''; publish(s);
    try {
      beforeRequest(s);
      const core = await endpoints.intake.documentCore(s.core.document.id) as IntakeCore;
      if (!s.active) return;
      validateFreshCore(s.core, core);
      if (!core.write_enabled) {
        s.core = core; s.running = false; s.status = 'error'; s.error = disabledText; publish(s); return;
      }
      const remote = initialMetadata(core, true);
      const pendingConflicts = changed(s.draft, s.displayed).filter((field) =>
        !equal(get(remote, field), get(s.stored, field)) && !equal(get(remote, field), get(s.draft, field)));
      if (pendingConflicts.length) {
        s.status = 'conflict'; s.error = conflictText;
        s.conflictVersions = Object.fromEntries(pendingConflicts.map((field) => [field, s.versions[field] ?? 0]));
        s.conflict = {
          code: 'source_revision_conflict', message: conflictText, expected_modified: s.expected,
          current_modified: core.document.modified,
          conflicts: pendingConflicts.map((field) => ({
            field, label: field, loaded_value: get(s.stored, field),
            paperless_value: get(remote, field), owl_value: get(s.draft, field),
          })),
        };
      } else {
        const dirtyFields = new Set(changed(s.draft, s.displayed));
        for (const field of keys(s.stored, remote)) {
          if (!dirtyFields.has(field) && equal(get(s.displayed, field), get(s.stored, field))) {
            put(s.draft, field, get(remote, field));
            put(s.displayed, field, get(remote, field));
          }
        }
        s.stored = remote;
        s.core = core;
        s.expected = core.document.modified;
        s.uncertain = null;
        s.recovering = false;
        s.status = 'ready';
      }
      s.running = false; publish(s);
      if (!s.uncertain && s.status === 'ready') schedule(s);
    } catch (error) {
      if (!s.active) return;
      s.running = false; s.status = 'error'; s.error = errorText(error); publish(s);
    }
  }, [beforeRequest, publish, schedule]);

  const resolveConflict = useCallback(async (choices: Record<string, ConflictChoice>) => {
    const s = ref.current;
    if (!s || s.running || s.status !== 'conflict') return;
    if (s.uncertain) { s.error = uncertainText; publish(s); return; }
    if (!s.core.write_enabled) { s.error = disabledText; publish(s); return; }
    const conflict = s.conflict;
    if (!conflict?.conflicts.length) {
      s.error = 'Conflict details are unavailable; preserve the draft and refresh before resolving.';
      publish(s); return;
    }
    const knownFields = new Set(keys(s.stored, s.draft));
    if (conflict.conflicts.some(({ field }) => !knownFields.has(field)
      || (choices[field] !== 'paperless' && choices[field] !== 'owl'))) {
      s.error = 'Choose Paperless or OWL for every supported conflicting field.';
      publish(s); return;
    }
    s.running = true; s.status = 'saving'; s.error = ''; publish(s);
    try {
      beforeRequest(s);
      const core = await endpoints.intake.documentCore(s.core.document.id) as IntakeCore;
      if (!s.active) return;
      validateFreshCore(s.core, core);
      if (!core.write_enabled) {
        s.core = core; s.running = false; s.status = 'conflict'; s.error = disabledText; publish(s); return;
      }
      const remote = initialMetadata(core, true);
      const conflictFields = new Set(conflict.conflicts.map(({ field }) => field));
      const changedRemote = conflict.conflicts.some(({ field, paperless_value }) =>
        !equal(get(remote, field), conflictValue(field, paperless_value)));
      const additional = changed(s.draft, s.displayed).filter((field) => !conflictFields.has(field)
        && !equal(get(remote, field), get(s.stored, field)) && !equal(get(remote, field), get(s.draft, field)));
      if (changedRemote || additional.length) {
        for (const field of additional) s.conflictVersions[field] = s.versions[field] ?? 0;
        const fields = [...new Set([...conflictFields, ...additional])];
        s.conflict = {
          code: 'source_revision_conflict', message: conflictText, expected_modified: s.expected,
          current_modified: core.document.modified,
          conflicts: fields.map((field) => ({
            field, label: conflict.conflicts.find((item) => item.field === field)?.label ?? field,
            loaded_value: get(s.stored, field), paperless_value: get(remote, field), owl_value: get(s.draft, field),
          })),
        };
        s.running = false; s.status = 'conflict';
        s.error = 'The saved metadata changed again. Review the updated conflicts.';
        publish(s); return;
      }
      const dirtyFields = new Set(changed(s.draft, s.displayed));
      for (const field of keys(s.stored, remote)) {
        if (conflictFields.has(field)) {
          if (choices[field] === 'paperless'
            && (s.versions[field] ?? 0) === (s.conflictVersions[field] ?? -1)) {
            put(s.draft, field, get(remote, field));
          }
          put(s.displayed, field, get(remote, field));
        } else if (!dirtyFields.has(field) && equal(get(s.displayed, field), get(s.stored, field))) {
          put(s.draft, field, get(remote, field));
          put(s.displayed, field, get(remote, field));
        }
      }
      s.stored = remote; s.core = core; s.expected = core.document.modified;
      s.conflict = null; s.conflictVersions = {}; s.recovering = false;
      s.running = false; s.status = 'ready'; s.error = '';
      publish(s); schedule(s);
    } catch (error) {
      if (!s.active) return;
      s.running = false; s.status = 'conflict'; s.error = errorText(error); publish(s);
    }
  }, [beforeRequest, publish, schedule]);

  const undo = useCallback(() => {
    const s = ref.current;
    if (!s || !s.lastSaved || s.undo || s.uncertain?.undo || (s.status !== 'ready' && s.status !== 'saving')) return;
    s.undo = copy(s.lastSaved);
    publish(s); schedule(s);
  }, [publish, schedule]);
  const snapshot = useCallback((): MetadataAutosaveSnapshot | null => {
    const s = ref.current;
    return s ? sessionSnapshot(s) : null;
  }, []);
  const restore = useCallback((core: IntakeCore, saved: MetadataAutosaveSnapshot) => {
    validateSnapshot(saved, core.document.id);
    const active = ref.current;
    const blocked = active?.core.document.id === core.document.id && active.uncertain
      ? active.uncertain : unresolved.current.get(core.document.id);
    if (blocked && JSON.stringify(blocked) !== JSON.stringify(saved.uncertain)) throw new Error(uncertainText);
    start(core, saved.displayedBaseline, saved.storedBaseline, saved.identifierClass);
    const s = ref.current!;
    s.draft = copy(saved.draft); s.expected = saved.expectedModified; s.uncertain = copy(saved.uncertain);
    s.lastSavedModified = saved.lastSavedModified;
    s.lastSaved = copy(saved.lastSaved); s.undo = copy(saved.pendingUndo);
    s.versions = copy(saved.versions ?? {}); s.conflict = copy(saved.conflict ?? null);
    s.conflictVersions = copy(saved.conflictVersions ?? {});
    s.postSaveWarning = saved.postSaveWarning ?? '';
    s.recovering = true;
    s.status = s.conflict && !s.uncertain ? 'conflict' : 'error';
    s.error = s.uncertain ? uncertainText : !core.write_enabled ? disabledText
      : s.conflict ? conflictText : 'Recovered edits require review before saving.';
    publish(s);
  }, [start, publish]);

  const dismissPostSaveWarning = useCallback(() => {
    const s = ref.current;
    if (!s) return;
    s.postSaveWarning = '';
    publish(s);
  }, [publish]);

  return { ...state, initialize, clear, change, retry, undo, resolveConflict, setIdentifierClass, addSavedTag, snapshot, restore, dismissPostSaveWarning };
}
