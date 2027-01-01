import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, endpoints } from '../../lib/api';
import { ACCOUNT_IDENTIFIER_CLASSES, type AccountIdentifierClass } from '../../lib/accountIdentifier';
import {
  initialMetadata, sourceConflictDetails, sparseMetadataPatch,
  type ConflictChoice, type IntakeCore, type IntakeSavePayload, type MetadataDraft, type SourceConflictDetails,
} from './documentDetailsModel';

type Status = 'idle' | 'ready' | 'saving' | 'error' | 'conflict';
type Field = string;
export type MetadataAutosaveSaveResult = { document: { modified: string }; warnings?: Array<{ message: string }>; filed?: boolean };
type SaveResult = MetadataAutosaveSaveResult;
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
  recoveryLock?: MetadataAutosaveRecoveryLock;
}
/** Previous and attempted snapshots omit recoveryLock to avoid recursive records. */
export interface MetadataAutosaveRecoveryLock {
  message: string;
  previousSnapshot: MetadataAutosaveSnapshot;
  attemptedSnapshot: MetadataAutosaveSnapshot;
  incomingSnapshots: MetadataAutosaveSnapshot[];
  storedValue?: string | null;
}
/** Optionally include the untouched raw storage value when a comparison fails. */
export class MetadataAutosaveRecoveryError extends Error {
  readonly storedValue?: string | null;
  constructor(message: string, storedValue?: string | null) {
    super(message);
    this.storedValue = storedValue;
  }
}
/** Compare the document's persisted value with previousSnapshot before replacing
 * it with snapshot, or removing it when canRemoveSnapshot is true. */
export interface MetadataAutosaveRecoveryUpdate {
  documentId: number;
  snapshot: MetadataAutosaveSnapshot;
  previousSnapshot: MetadataAutosaveSnapshot;
  canRemoveSnapshot: boolean;
  outcome: 'pending' | 'uncertain' | 'saved' | 'rejected' | 'conflict' | 'reconciled';
  payload: IntakeSavePayload;
  result?: MetadataAutosaveSaveResult;
  error?: string;
  recoveryLock?: MetadataAutosaveRecoveryLock;
}

type Options = {
  debounceMs?: number;
  beforeDispatch: (snapshot: MetadataAutosaveSnapshot) => void;
  getSuggestionSelections?: () => NonNullable<IntakeSavePayload['suggestion_selections']>;
  onSaved?: (result: SaveResult | null, payload: IntakeSavePayload) => void;
  onRecoveryUpdate?: (update: MetadataAutosaveRecoveryUpdate) => void;
  onRecoveryBlocked?: (documentId: number) => void;
  beforeManualRecovery?: (original: MetadataAutosaveSnapshot, recovered: MetadataAutosaveSnapshot) => void;
};
type Session = {
  active: boolean;
  attachment: object | null;
  emit: (() => void) | null;
  resume: (() => void) | null;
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
  pendingNotifications: number;
  recoveryLock: MetadataAutosaveRecoveryLock | null;
  versions: Record<Field, number>;
  conflictVersions: Record<Field, number>;
  timer: ReturnType<typeof setTimeout> | null;
};
type TrackedOperation = {
  session: Session;
  attachment: object | null;
  detached: boolean;
  batch: Batch;
  outcome: MetadataAutosaveRecoveryUpdate['outcome'];
  result?: SaveResult;
  error?: string;
  callback?: Options['onRecoveryUpdate'];
  blockedCallback?: Options['onRecoveryBlocked'];
};
const trackedOperations = new Map<number, TrackedOperation>();
const lockedSessions = new Map<number, Session>();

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
export const MANUAL_RECOVERY_CONFIRMATION = 'An administrator has stopped and drained all previous writes to this document.';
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
  if (value.recoveryLock !== undefined) {
    const lock = value.recoveryLock;
    if (!record(lock) || typeof lock.message !== 'string' || !Array.isArray(lock.incomingSnapshots)
      || (lock.storedValue !== undefined && lock.storedValue !== null && typeof lock.storedValue !== 'string')) {
      throw new Error('Invalid metadata recovery lock.');
    }
    for (const snapshot of [lock.previousSnapshot, lock.attemptedSnapshot]) {
      if (!record(snapshot) || snapshot.recoveryLock !== undefined) throw new Error('Invalid metadata recovery lock.');
      validateSnapshot(snapshot, documentId);
    }
    for (const snapshot of lock.incomingSnapshots) validateSnapshot(snapshot, documentId);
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
    ...(s.recoveryLock ? { recoveryLock: s.recoveryLock } : {}),
  });
}
function unlockedSnapshot(snapshot: MetadataAutosaveSnapshot): MetadataAutosaveSnapshot {
  const result = copy(snapshot);
  delete result.recoveryLock;
  return result;
}
function notifyBlocked(operation: TrackedOperation) {
  try {
    const result: unknown = operation.blockedCallback?.(operation.session.core.document.id);
    if (result && (typeof result === 'object' || typeof result === 'function')
      && typeof (result as PromiseLike<unknown>).then === 'function') void Promise.resolve(result).catch(() => {});
  } catch { /* The lock remains in force. */ }
}
function lockRecovery(operation: TrackedOperation, update: MetadataAutosaveRecoveryUpdate, error: unknown, incoming?: MetadataAutosaveSnapshot) {
  const s = operation.session;
  if (!s.recoveryLock) {
    s.recoveryLock = {
      message: errorText(error),
      previousSnapshot: unlockedSnapshot(update.previousSnapshot),
      attemptedSnapshot: unlockedSnapshot(update.snapshot),
      incomingSnapshots: [],
      ...(error instanceof MetadataAutosaveRecoveryError && error.storedValue !== undefined
        ? { storedValue: error.storedValue } : {}),
    };
  }
  if (incoming && !s.recoveryLock.incomingSnapshots.some((item) => JSON.stringify(item) === JSON.stringify(incoming))) {
    s.recoveryLock.incomingSnapshots.push(copy(incoming));
  }
  lockedSessions.set(s.core.document.id, s);
  if (s.timer) clearTimeout(s.timer);
  s.timer = null;
  s.postSaveWarning = addWarning(s.postSaveWarning, `Recovery update could not be persisted: ${errorText(error)}`);
  s.emit?.();
  notifyBlocked(operation);
}
function recoveryUpdate(operation: TrackedOperation, previousSnapshot = sessionSnapshot(operation.session)): MetadataAutosaveRecoveryUpdate {
  return {
    documentId: operation.session.core.document.id,
    snapshot: sessionSnapshot(operation.session),
    previousSnapshot: copy(previousSnapshot),
    canRemoveSnapshot: operation.session.status === 'ready' && !operation.session.running
      && !operation.session.uncertain && !operation.session.undo && !operation.session.recovering
      && !operation.session.pendingNotifications && !operation.session.postSaveWarning && !operation.session.recoveryLock
      && !changed(operation.session.draft, operation.session.displayed).length,
    outcome: operation.outcome,
    payload: copy(operation.batch.payload),
    ...(operation.result ? { result: copy(operation.result) } : {}),
    ...(operation.error ? { error: operation.error } : {}),
    ...(operation.session.recoveryLock ? { recoveryLock: copy(operation.session.recoveryLock) } : {}),
  };
}
function notifyRecovery(operation: TrackedOperation, previousSnapshot?: MetadataAutosaveSnapshot) {
  if (operation.session.recoveryLock) { notifyBlocked(operation); return; }
  const update = recoveryUpdate(operation, previousSnapshot);
  if (!operation.callback) {
    lockRecovery(operation, update, new Error('A recovery update callback is required.'));
    return;
  }
  const report = (error: unknown) => {
    lockRecovery(operation, update, error);
  };
  try {
    const result: unknown = operation.callback(update);
    if (result && (typeof result === 'object' || typeof result === 'function')
      && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(report);
      report(new Error('Recovery updates must be persisted synchronously.'));
    }
  } catch (error) { report(error); }
}
function interruptRefresh(s: Session, attachment: object | null, status: 'error' | 'conflict'): boolean {
  if (s.active && s.attachment === attachment) return false;
  const previous = sessionSnapshot(s);
  s.running = false;
  s.status = status;
  s.error = 'The document changed while refreshing. Retry the refresh.';
  s.emit?.();
  const operation = trackedOperations.get(s.core.document.id);
  if (operation?.session === s) {
    operation.error = s.error;
    notifyRecovery(operation, previous);
  }
  return true;
}
function markReconciled(s: Session) {
  const operation = trackedOperations.get(s.core.document.id);
  if (operation?.session === s && !s.uncertain
    && (operation.outcome === 'conflict' || operation.outcome === 'rejected')) {
    operation.outcome = 'reconciled';
    operation.error = undefined;
    operation.result = undefined;
  }
}

/**
 * The owner must persist recovery updates and snapshots for browser reloads;
 * no storage is used. Detached operations are retained for this module's lifetime.
 * beforeDispatch must synchronously persist the supplied snapshot or throw;
 * it runs before every request and a failure prevents that request.
 * onRecoveryUpdate is synchronous and reports detachment and late outcomes;
 * consumers must compare previousSnapshot before changing per-document storage
 * and throw on mismatch or failure. MetadataAutosaveRecoveryError can include
 * the untouched raw storage value. A missing or failed callback locks the
 * document; it is not retried. onRecoveryBlocked signals lock changes.
 * getRecoveries lists retained operations. forgetRecovery removes a settled,
 * clean operation only if its current snapshot matches the supplied snapshot.
 * getRecoveryLocks includes locked documents even without a tracked request.
 * Locks have no release API; preserve both versions for manual reconciliation.
 * They survive remounts in this realm and are included in snapshots, but the
 * caller must preserve those snapshots separately to survive a page reload.
 * Restoring a tracked document keeps its live draft; an incoming newer or
 * incomparable draft is rejected rather than overwritten.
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
  const resumeRef = useRef<(session: Session) => void>(() => {});
  const [state, setState] = useState<{
    draft: MetadataDraft | null; storedBaseline: MetadataDraft | null; expectedModified: string | null; identifierClass: AccountIdentifierClass | null;
    lastSavedModified: string | null; status: Status; error: string; dirty: boolean; unsaved: boolean;
    conflict: SourceConflictDetails | null; canUndo: boolean; postSaveWarning: string; recoveryLock: MetadataAutosaveRecoveryLock | null;
  }>({ draft: null, storedBaseline: null, expectedModified: null, identifierClass: null, lastSavedModified: null, status: 'idle', error: '', dirty: false, unsaved: false, conflict: null, canUndo: false, postSaveWarning: '', recoveryLock: null });

  const publish = useCallback((s: Session) => {
    if (!s.active || ref.current !== s) return;
    const dirty = changed(s.draft, s.displayed).length > 0;
    setState({
      draft: copy(s.draft), storedBaseline: copy(s.stored), status: s.recoveryLock ? 'error' : s.status,
      error: s.recoveryLock ? 'Recovery storage could not be reconciled. Preserve both drafts; further writes are blocked.' : s.error, dirty,
      expectedModified: s.expected, lastSavedModified: s.lastSavedModified,
      identifierClass: s.identifierClass,
      unsaved: dirty || s.running || !!s.uncertain || !!s.undo || s.recovering || s.status === 'conflict' || !!s.recoveryLock,
      conflict: s.conflict, canUndo: !!s.lastSaved && !s.undo && !s.recoveryLock,
      postSaveWarning: s.postSaveWarning,
      recoveryLock: copy(s.recoveryLock),
    });
  }, []);

  const deactivate = useCallback(() => {
    const s = ref.current;
    if (s) {
      s.active = false;
      s.attachment = null;
      s.emit = null;
      s.resume = null;
      if (s.timer) clearTimeout(s.timer);
      s.timer = null;
      const operation = trackedOperations.get(s.core.document.id);
      if (operation?.session === s) {
        operation.detached = true;
        notifyRecovery(operation);
      }
    }
    ref.current = null;
  }, []);
  useEffect(() => () => deactivate(), [deactivate]);

  const attach = useCallback((s: Session) => {
    if (ref.current === s && s.active) { publish(s); return; }
    if (s.active) throw new Error('This document is already open in another metadata autosave session.');
    deactivate();
    s.active = true; s.attachment = {}; ref.current = s;
    const operation = trackedOperations.get(s.core.document.id);
    if (operation?.session === s) {
      if (optionsRef.current.onRecoveryUpdate) operation.callback = optionsRef.current.onRecoveryUpdate;
      operation.blockedCallback = optionsRef.current.onRecoveryBlocked;
    }
    s.emit = () => publish(s);
    s.resume = () => resumeRef.current(s);
    publish(s);
    if (!s.running && !s.uncertain && !s.recoveryLock && s.status === 'ready') s.resume();
  }, [deactivate, publish]);

  const start = useCallback((core: IntakeCore, displayedDraft: MetadataDraft, storedBaseline: MetadataDraft, identifierClass: AccountIdentifierClass) => {
    deactivate();
    const s: Session = {
      active: false, attachment: null, emit: null, resume: null,
      core: copy(core), draft: copy(displayedDraft), displayed: copy(displayedDraft),
      stored: copy(storedBaseline), expected: core.document.modified, lastSavedModified: core.document.modified, identifierClass,
      running: false, uncertain: null, lastSaved: null, undo: null, recovering: false, externalTagDuringSave: false,
      status: core.write_enabled ? 'ready' : 'error', error: core.write_enabled ? '' : disabledText, recoveryLock: null,
      conflict: null, postSaveWarning: '', pendingNotifications: 0, versions: {}, conflictVersions: {}, timer: null,
    };
    attach(s);
  }, [attach, deactivate]);
  const initialize = useCallback((core: IntakeCore, displayedDraft: MetadataDraft, storedBaseline: MetadataDraft, identifierClass: AccountIdentifierClass) => {
    const locked = lockedSessions.get(core.document.id);
    if (locked) { attach(locked); return; }
    const operation = trackedOperations.get(core.document.id);
    if (operation) {
      attach(operation.session);
      return;
    }
    start(core, displayedDraft, storedBaseline, identifierClass);
  }, [attach, start]);
  const clear = useCallback(() => {
    deactivate();
    setState({ draft: null, storedBaseline: null, expectedModified: null, identifierClass: null, lastSavedModified: null, status: 'idle', error: '', dirty: false, unsaved: false, conflict: null, canUndo: false, postSaveWarning: '', recoveryLock: null });
  }, [deactivate]);

  const flushRef = useRef<(s: Session) => Promise<void>>(async () => {});
  const schedule = useCallback((s: Session) => {
    if (s.timer) clearTimeout(s.timer);
    if (!s.active || !s.core.write_enabled || s.running || s.uncertain || s.recoveryLock || s.status === 'conflict' || s.status === 'error') return;
    s.timer = setTimeout(() => { s.timer = null; void flushRef.current(s); }, optionsRef.current.debounceMs ?? 500);
  }, []);
  resumeRef.current = schedule;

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
  const notifySaved = useCallback((s: Session, result: SaveResult, payload: IntakeSavePayload, operation: TrackedOperation) => {
    const callback = optionsRef.current.onSaved;
    if (!callback) return;
    const report = (error: unknown) => {
      const previousSnapshot = sessionSnapshot(s);
      s.postSaveWarning = addWarning(s.postSaveWarning, `Metadata was saved, but the post-save callback failed: ${errorText(error)}`);
      s.emit?.();
      if ((!s.active || s.attachment !== operation.attachment)
        && trackedOperations.get(s.core.document.id)?.session === s) notifyRecovery(operation, previousSnapshot);
    };
    s.pendingNotifications += 1;
    try {
      const callbackResult: unknown = callback(result, payload);
      if (callbackResult && (typeof callbackResult === 'object' || typeof callbackResult === 'function')
        && typeof (callbackResult as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(callbackResult).then(() => {
          s.pendingNotifications -= 1;
          if ((!s.active || s.attachment !== operation.attachment)
            && trackedOperations.get(s.core.document.id)?.session === s) notifyRecovery(operation);
        }, (error: unknown) => {
          s.pendingNotifications -= 1;
          report(error);
        });
      } else s.pendingNotifications -= 1;
    } catch (error) {
      s.pendingNotifications -= 1;
      report(error);
    }
  }, []);
  const beforeRequest = useCallback((s: Session) => {
    if (s.recoveryLock) throw new Error('Recovery is blocked; preserve both drafts before continuing.');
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
    if (!s.active || s.running || s.uncertain || s.recoveryLock || s.status === 'conflict' || s.status === 'error') return;
    if (!s.core.write_enabled) { s.status = 'error'; s.error = disabledText; publish(s); return; }
    let batch: Batch;
    const pendingUndo = s.undo;
    try {
      const undo = s.undo;
      const fields = undo ? undo.fields : changed(s.draft, s.displayed);
      if (!fields.length) { s.status = 'ready'; markReconciled(s); publish(s); return; }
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
        s.undo = null; s.status = 'ready'; markReconciled(s); publish(s); return;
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
    const documentId = s.core.document.id;
    const previousOperation = trackedOperations.get(documentId);
    if (previousOperation && previousOperation.session !== s) {
      s.uncertain = null; s.running = false; s.status = 'error';
      s.error = 'Another metadata save owns this document.';
      publish(s); return;
    }
    const operation: TrackedOperation = {
      session: s, attachment: s.attachment, detached: false, batch, outcome: 'pending',
      callback: optionsRef.current.onRecoveryUpdate,
      blockedCallback: optionsRef.current.onRecoveryBlocked,
    };
    trackedOperations.set(documentId, operation);
    try {
      beforeRequest(s);
    } catch (error) {
      if (previousOperation) trackedOperations.set(documentId, previousOperation);
      else trackedOperations.delete(documentId);
      s.uncertain = null; s.running = false; s.status = 'error';
      s.error = `Draft recovery could not be saved; no request was sent. ${errorText(error)}`;
      publish(s); return;
    }
    if (pendingUndo) s.undo = null;
    let result: SaveResult;
    try {
      result = await endpoints.intake.saveDocument(s.core.document.id, batch.payload) as SaveResult;
      if (!result.document?.modified) throw new Error('Save response did not include a document revision.');
    } catch (error) {
      if (trackedOperations.get(documentId) !== operation) return;
      const previousSnapshot = sessionSnapshot(s);
      s.running = false;
      s.conflict = sourceConflictDetails(error);
      if (s.conflict) {
        operation.outcome = 'conflict';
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
          operation.outcome = 'rejected';
          s.uncertain = null;
          s.externalTagDuringSave = false;
          if (pendingUndo) s.undo = pendingUndo;
        } else operation.outcome = 'uncertain';
        s.status = 'error';
      }
      s.error = errorText(error);
      operation.error = s.error;
      s.emit?.();
      if (s.recoveryLock) notifyBlocked(operation);
      else if (!s.active || s.attachment !== operation.attachment) notifyRecovery(operation, previousSnapshot);
      return;
    }
    if (trackedOperations.get(documentId) !== operation) return;
    const previousSnapshot = sessionSnapshot(s);
    operation.outcome = 'saved';
    operation.result = result;
    const refreshTags = s.externalTagDuringSave && batch.fields.includes('tags');
    s.externalTagDuringSave = false;
    acknowledge(s, batch, result.document.modified);
    s.uncertain = null; s.running = false;
    s.recovering = refreshTags;
    s.status = refreshTags ? 'error' : 'ready';
    s.error = refreshTags ? 'A tag was saved concurrently. Refresh the saved metadata before continuing.' : '';
    s.emit?.();
    if (s.recoveryLock) notifyBlocked(operation);
    else if (s.active && s.attachment === operation.attachment) notifySaved(s, result, batch.payload, operation);
    else notifyRecovery(operation, previousSnapshot);
    if (!refreshTags) s.resume?.();
  };

  const change = useCallback((update: MetadataDraft | ((draft: MetadataDraft) => MetadataDraft)) => {
    const s = ref.current;
    if (!s) return;
    const next = typeof update === 'function' ? update(copy(s.draft)) : update;
    for (const field of changed(s.draft, next)) s.versions[field] = (s.versions[field] ?? 0) + 1;
    s.draft = copy(next);
    if (s.status === 'error' && s.core.write_enabled && !s.uncertain && !s.recovering && !s.recoveryLock) { s.status = 'ready'; s.error = ''; }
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
    if (!s || s.recoveryLock || s.running || s.status === 'conflict') return;
    if (s.uncertain) {
      s.status = 'error'; s.error = uncertainText; publish(s); return;
    }
    if (!s.core.write_enabled) { s.status = 'error'; s.error = disabledText; publish(s); return; }
    if (!s.uncertain && !s.recovering) { s.status = 'ready'; s.error = ''; publish(s); schedule(s); return; }
    const attachment = s.attachment;
    s.running = true; s.status = 'saving'; s.error = ''; publish(s);
    try {
      beforeRequest(s);
      const core = await endpoints.intake.documentCore(s.core.document.id) as IntakeCore;
      if (interruptRefresh(s, attachment, 'error')) return;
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
      if (interruptRefresh(s, attachment, 'error')) return;
      s.running = false; s.status = 'error'; s.error = errorText(error); publish(s);
    }
  }, [beforeRequest, publish, schedule]);

  const recoverAfterAdministratorDrain = useCallback((confirmation: string) => {
    const s = ref.current;
    if (!s || !s.active || s.running || s.recoveryLock || !s.uncertain
      || confirmation !== MANUAL_RECOVERY_CONFIRMATION) return false;
    const persist = optionsRef.current.beforeManualRecovery;
    if (!persist) return false;
    const original = sessionSnapshot(s);
    const recovered = copy(original);
    recovered.uncertain = null;
    recovered.postSaveWarning = addWarning(s.postSaveWarning,
      'The previous save outcome is still unknown. An operator attested that an administrator stopped and drained prior writes; review the draft against Paperless before saving again.');
    try {
      const before = JSON.stringify(original);
      const result: unknown = persist(copy(original), copy(recovered));
      if (result && (typeof result === 'object' || typeof result === 'function')
        && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(() => {});
        throw new Error('Manual recovery evidence must be persisted synchronously.');
      }
      if (!s.active || ref.current !== s || JSON.stringify(sessionSnapshot(s)) !== before) {
        throw new Error('The draft changed during manual recovery.');
      }
    } catch (error) {
      s.error = `Manual recovery was not applied. Preserve the original draft. ${errorText(error)}`;
      publish(s);
      return false;
    }
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    trackedOperations.delete(s.core.document.id);
    s.uncertain = null;
    s.recovering = true;
    s.status = 'error';
    s.error = 'Prior writes were manually declared drained, not successful. Review current Paperless values before saving this draft.';
    s.postSaveWarning = recovered.postSaveWarning ?? '';
    publish(s);
    return true;
  }, [publish]);

  const resolveConflict = useCallback(async (choices: Record<string, ConflictChoice>) => {
    const s = ref.current;
    if (!s || s.recoveryLock || s.running || s.status !== 'conflict') return;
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
    const attachment = s.attachment;
    s.running = true; s.status = 'saving'; s.error = ''; publish(s);
    try {
      beforeRequest(s);
      const core = await endpoints.intake.documentCore(s.core.document.id) as IntakeCore;
      if (interruptRefresh(s, attachment, 'conflict')) return;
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
      markReconciled(s);
      publish(s); schedule(s);
    } catch (error) {
      if (interruptRefresh(s, attachment, 'conflict')) return;
      s.running = false; s.status = 'conflict'; s.error = errorText(error); publish(s);
    }
  }, [beforeRequest, publish, schedule]);

  const undo = useCallback(() => {
    const s = ref.current;
    if (!s || s.recoveryLock || !s.lastSaved || s.undo || s.uncertain?.undo || (s.status !== 'ready' && s.status !== 'saving')) return;
    s.undo = copy(s.lastSaved);
    publish(s); schedule(s);
  }, [publish, schedule]);
  const snapshot = useCallback((): MetadataAutosaveSnapshot | null => {
    const s = ref.current;
    return s ? sessionSnapshot(s) : null;
  }, []);
  const restore = useCallback((core: IntakeCore, saved: MetadataAutosaveSnapshot) => {
    validateSnapshot(saved, core.document.id);
    const locked = lockedSessions.get(core.document.id);
    if (locked) {
      if (!locked.recoveryLock!.incomingSnapshots.some((item) => JSON.stringify(item) === JSON.stringify(saved))) {
        locked.recoveryLock!.incomingSnapshots.push(copy(saved));
      }
      locked.emit?.();
      const tracked = trackedOperations.get(core.document.id);
      if (tracked) notifyBlocked(tracked);
      throw new Error('Recovery is blocked; preserve both drafts before continuing.');
    }
    const operation = trackedOperations.get(core.document.id);
    if (operation) {
      const current = operation.session;
      const live = sessionSnapshot(current);
      const protectedFields = ['displayedBaseline', 'storedBaseline', 'expectedModified', 'lastSavedModified',
        'uncertain', 'lastSaved', 'pendingUndo', 'conflict', 'conflictVersions'] as const;
      if (saved.recoveryLock || saved.identifierClass !== current.identifierClass
        || protectedFields.some((field) => JSON.stringify(saved[field]) !== JSON.stringify(live[field]))
        || Object.entries(saved.versions ?? {}).some(([field, version]) => version > (current.versions[field] ?? 0))
        || (!!saved.postSaveWarning && saved.postSaveWarning !== current.postSaveWarning)
        || changed(saved.draft, current.draft).some((field) =>
          saved.versions?.[field] === undefined || saved.versions[field] >= (current.versions[field] ?? 0))) {
        lockRecovery(operation, recoveryUpdate(operation),
          new Error('A different or newer recovery draft exists; preserve both drafts before continuing.'), saved);
        throw new Error('A different or newer recovery draft exists; preserve both drafts before continuing.');
      }
      attach(current); return;
    }
    start(core, saved.displayedBaseline, saved.storedBaseline, saved.identifierClass);
    const s = ref.current!;
    s.draft = copy(saved.draft); s.expected = saved.expectedModified; s.uncertain = copy(saved.uncertain);
    s.lastSavedModified = saved.lastSavedModified;
    s.lastSaved = copy(saved.lastSaved); s.undo = copy(saved.pendingUndo);
    s.versions = copy(saved.versions ?? {}); s.conflict = copy(saved.conflict ?? null);
    s.conflictVersions = copy(saved.conflictVersions ?? {});
    s.postSaveWarning = saved.postSaveWarning ?? '';
    s.recoveryLock = copy(saved.recoveryLock ?? null);
    if (s.recoveryLock) {
      if (s.timer) clearTimeout(s.timer);
      s.timer = null;
      lockedSessions.set(core.document.id, s);
    }
    s.recovering = true;
    s.status = s.conflict && !s.uncertain ? 'conflict' : 'error';
    s.error = s.uncertain ? uncertainText : !core.write_enabled ? disabledText
      : s.conflict ? conflictText : 'Recovered edits require review before saving.';
    if (s.uncertain) {
      trackedOperations.set(core.document.id, {
        session: s, attachment: null, detached: true, batch: s.uncertain, outcome: 'uncertain',
        callback: optionsRef.current.onRecoveryUpdate,
        blockedCallback: optionsRef.current.onRecoveryBlocked,
      });
    }
    publish(s);
  }, [attach, start, publish]);
  const getRecoveries = useCallback(() => Array.from(trackedOperations.values())
    .filter((operation) => !!operation.session.recoveryLock || operation.detached || (operation.outcome !== 'saved' && operation.outcome !== 'reconciled'))
    .map((operation) => recoveryUpdate(operation)), []);
  const getRecoveryLocks = useCallback(() => Array.from(lockedSessions, ([documentId, session]) => ({
    documentId, snapshot: sessionSnapshot(session), recoveryLock: copy(session.recoveryLock!),
  })), []);
  const forgetRecovery = useCallback((documentId: number, expectedSnapshot: MetadataAutosaveSnapshot) => {
    const operation = trackedOperations.get(documentId);
    if (!operation) return false;
    const current = recoveryUpdate(operation);
    if (lockedSessions.has(documentId) || !current.canRemoveSnapshot || JSON.stringify(current.snapshot) !== JSON.stringify(expectedSnapshot)) return false;
    trackedOperations.delete(documentId);
    return true;
  }, []);

  const dismissPostSaveWarning = useCallback(() => {
    const s = ref.current;
    if (!s || s.recoveryLock) return;
    s.postSaveWarning = '';
    publish(s);
  }, [publish]);

  return { ...state, initialize, clear, change, retry, recoverAfterAdministratorDrain, undo, resolveConflict, setIdentifierClass, addSavedTag, snapshot, restore, dismissPostSaveWarning, getRecoveries, getRecoveryLocks, forgetRecovery };
}
