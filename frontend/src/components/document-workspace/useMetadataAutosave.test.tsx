import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError, endpoints } from '../../lib/api';
import { initialMetadata, type IntakeCore, type IntakeSavePayload } from './documentDetailsModel';
import useRealMetadataAutosave from './useMetadataAutosave';

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return { ...actual, endpoints: { intake: { saveDocument: vi.fn(), documentCore: vi.fn() } } };
});

const save = vi.mocked(endpoints.intake.saveDocument);
const load = vi.mocked(endpoints.intake.documentCore);
const useMetadataAutosave = (options: Partial<Parameters<typeof useRealMetadataAutosave>[0]> = {}) =>
  useRealMetadataAutosave({ ...options, beforeDispatch: options.beforeDispatch ?? (() => {}) });
const core = (title = 'Original', modified = 'v1'): IntakeCore => ({
  document: {
    id: 42, title, modified, tags: [1], review_fields: [
      { field: 3, field_key: 'account_identifier', name: 'Account', value: 'recovered',
        stored_value: 'stored', recovered_from_document: true, editable: true, audit: false },
    ],
  },
  taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
  preview_url: '', write_enabled: true,
  analysis: { status: 'fresh', available: true, reasons: [], analyzer_version: '', current_source_fingerprint: '' },
});
const init = (result: { current: ReturnType<typeof useMetadataAutosave> }, value = core()) =>
  act(() => result.current.initialize(value, initialMetadata(value), initialMetadata(value, true), 'service_account'));
const payload = (index: number) => save.mock.calls[index][1] as IntakeSavePayload;
const success = (modified: string) => ({ document: { modified } });
const titleConflict = (remote = 'Remote') => new ApiError('Conflict', 409, {
  detail: {
    code: 'source_revision_conflict', message: 'Conflict', expected_modified: 'v1', current_modified: 'v2',
    conflicts: [{ field: 'title', label: 'Title', loaded_value: 'Original', paperless_value: remote, owl_value: 'First' }],
  },
});

beforeEach(() => {
  save.mockReset();
  load.mockReset();
});

it('serializes in-flight edits, retaining the original revision and omitting recovered fields', async () => {
  let finish!: (value: unknown) => void;
  save.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  save.mockResolvedValueOnce(success('v3'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  act(() => result.current.change((draft) => ({ ...draft, title: 'ignored' })));
  expect(result.current.draft).toBeNull();
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  act(() => result.current.change((draft) => ({ ...draft, title: 'Second' })));
  expect(result.current.unsaved).toBe(true);
  await act(async () => finish(success('v2')));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(result.current.unsaved).toBe(false));
  expect(payload(0).metadata).toEqual({ title: 'First' });
  expect(payload(1)).toMatchObject({ expected_modified: 'v1', metadata: { title: 'Second' }, base_metadata: { title: 'First' } });
  expect(result.current.storedBaseline?.customFields['3']).toBe('stored');
  expect(result.current.draft?.customFields['3']).toBe('recovered');
  expect(result.current.expectedModified).toBe('v1');
  expect(result.current.lastSavedModified).toBe('v3');
});

it('persists the exact in-flight snapshot synchronously before dispatch', async () => {
  const beforeDispatch = vi.fn((snapshot: NonNullable<ReturnType<ReturnType<typeof useMetadataAutosave>['snapshot']>>) => {
    expect(save).not.toHaveBeenCalled();
    expect(snapshot).toMatchObject({
      draft: { title: 'First' }, storedBaseline: { title: 'Original' }, expectedModified: 'v1',
      uncertain: { payload: { expected_modified: 'v1', metadata: { title: 'First' } } },
    });
  });
  save.mockResolvedValueOnce(success('v2'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0, beforeDispatch }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(beforeDispatch).toHaveBeenCalledOnce();
});

it('does not dispatch when synchronous snapshot persistence throws, and can retry', async () => {
  const beforeDispatch = vi.fn().mockImplementationOnce(() => { throw new Error('Storage full'); });
  save.mockResolvedValueOnce(success('v2'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0, beforeDispatch }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.status).toBe('error'));
  expect(result.current.error).toMatch(/no request was sent.*Storage full/);
  expect(result.current.snapshot()?.uncertain).toBeNull();
  expect(result.current.draft?.title).toBe('First');
  expect(result.current.unsaved).toBe(true);
  expect(save).not.toHaveBeenCalled();
  await act(async () => result.current.retry());
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(beforeDispatch).toHaveBeenCalledTimes(2);
});

it('rejects asynchronous persistence without sending a request', async () => {
  const beforeDispatch = vi.fn(async () => {});
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0, beforeDispatch }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.status).toBe('error'));
  expect(result.current.error).toMatch(/persisted synchronously/);
  expect(save).not.toHaveBeenCalled();
  expect(result.current.snapshot()?.uncertain).toBeNull();
});

it('fails closed when no persistence callback is provided', async () => {
  const { result } = renderHook(() => useRealMetadataAutosave({ debounceMs: 0 } as Parameters<typeof useRealMetadataAutosave>[0]));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.status).toBe('error'));
  expect(result.current.error).toMatch(/storage is required/);
  expect(save).not.toHaveBeenCalled();
});

it('also prevents conflict refresh when persisting its snapshot fails', async () => {
  const beforeDispatch = vi.fn().mockImplementationOnce(() => {})
    .mockImplementationOnce(() => { throw new Error('Storage full'); });
  save.mockRejectedValueOnce(titleConflict());
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0, beforeDispatch }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.status).toBe('conflict'));
  await act(async () => result.current.resolveConflict({ title: 'owl' }));
  expect(result.current.status).toBe('conflict');
  expect(result.current.error).toMatch(/Storage full/);
  expect(result.current.draft?.title).toBe('First');
  expect(load).not.toHaveBeenCalled();
});

it.each([422, 409])('treats a non-conflict HTTP %i as a definitive rejection', async (status) => {
  save.mockRejectedValueOnce(new ApiError('Rejected', status)).mockResolvedValueOnce(success('v2'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.status).toBe('error'));
  expect(result.current.error).toBe('Rejected');
  expect(result.current.snapshot()?.uncertain).toBeNull();
  expect(result.current.draft?.title).toBe('First');
  await act(async () => result.current.retry());
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(payload(1).metadata).toEqual({ title: 'First' });
});

it('does not release an uncertain write even if a read would show the sent value', async () => {
  save.mockRejectedValueOnce(new Error('Connection lost'));
  load.mockResolvedValue(core('First', 'v2'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.status).toBe('error'));
  act(() => result.current.change((draft) => ({ ...draft, title: 'Second' })));
  await act(async () => result.current.retry());
  expect(result.current.error).toMatch(/completion cannot be proven/);
  expect(result.current.draft?.title).toBe('Second');
  expect(load).not.toHaveBeenCalled();
  expect(save).toHaveBeenCalledTimes(1);
});

it('never retries an uncertain request whose base is still visible', async () => {
  save.mockRejectedValueOnce(new Error('Connection lost'));
  load.mockResolvedValue(core());
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.status).toBe('error'));
  await act(async () => result.current.retry());
  expect(result.current.error).toMatch(/may still complete/);
  expect(result.current.unsaved).toBe(true);
  expect(save).toHaveBeenCalledTimes(1);
});

it('retains backend conflict details', async () => {
  const detail = { code: 'source_revision_conflict', message: 'Conflict', expected_modified: 'v1', current_modified: 'v2', conflicts: [] };
  save.mockRejectedValue(new ApiError('Conflict', 409, { detail }));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'Changed' })));
  await waitFor(() => expect(result.current.status).toBe('conflict'));
  expect(result.current.conflict).toEqual(detail);
});

it('chooses OWL using the latest in-flight edit and the observed remote base', async () => {
  let fail!: (reason: unknown) => void;
  save.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
    .mockResolvedValueOnce(success('v3'));
  load.mockResolvedValue(core('Remote', 'v2'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  act(() => result.current.change((draft) => ({ ...draft, title: 'Latest' })));
  await act(async () => fail(titleConflict()));
  await act(async () => result.current.resolveConflict({ title: 'owl' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(payload(1)).toMatchObject({ expected_modified: 'v2', metadata: { title: 'Latest' }, base_metadata: { title: 'Remote' } });
  expect(result.current.draft?.customFields['3']).toBe('recovered');
});

it('accepts Paperless only when the field has not changed after the sent request', async () => {
  let fail!: (reason: unknown) => void;
  save.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  load.mockResolvedValue(core('Remote', 'v2'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  await act(async () => fail(titleConflict()));
  await act(async () => result.current.resolveConflict({ title: 'paperless' }));
  expect(result.current.draft?.title).toBe('Remote');
  expect(result.current.storedBaseline?.title).toBe('Remote');
  expect(result.current.unsaved).toBe(false);
  expect(save).toHaveBeenCalledTimes(1);
});

it('resolves multiple fields independently without saving untouched recovered values', async () => {
  const detail = {
    code: 'source_revision_conflict', message: 'Conflict', expected_modified: 'v1', current_modified: 'v2',
    conflicts: [
      { field: 'title', label: 'Title', loaded_value: 'Original', paperless_value: 'Remote', owl_value: 'First' },
      { field: 'custom_fields.3', label: 'Account', loaded_value: 'stored', paperless_value: 'remote account', owl_value: 'chosen' },
    ],
  };
  save.mockRejectedValueOnce(new ApiError('Conflict', 409, { detail })).mockResolvedValueOnce(success('v3'));
  const remote = core('Remote', 'v2');
  remote.document.review_fields![0] = { ...remote.document.review_fields![0], value: 'remote account', stored_value: 'remote account' };
  load.mockResolvedValue(remote);
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({
    ...draft, title: 'First', customFields: { ...draft.customFields, '3': 'chosen' },
  })));
  await waitFor(() => expect(result.current.status).toBe('conflict'));
  await act(async () => result.current.resolveConflict({ title: 'paperless', 'custom_fields.3': 'owl' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(result.current.draft?.title).toBe('Remote');
  expect(payload(1)).toMatchObject({
    expected_modified: 'v2', metadata: { custom_fields: [{ field: 3, value: 'chosen', identifier_class: 'service_account' }] },
    base_metadata: { custom_fields: [{ field: 3, value: 'remote account' }] },
  });
  expect(payload(1).metadata.title).toBeUndefined();
});

it('keeps a later Paperless-conflicting edit even if the user changed it back', async () => {
  let fail!: (reason: unknown) => void;
  save.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
    .mockResolvedValueOnce(success('v3'));
  load.mockResolvedValue(core('Remote', 'v2'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  act(() => {
    result.current.change((draft) => ({ ...draft, title: 'Later' }));
    result.current.change((draft) => ({ ...draft, title: 'First' }));
  });
  await act(async () => fail(titleConflict()));
  await act(async () => result.current.resolveConflict({ title: 'paperless' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(payload(1)).toMatchObject({ expected_modified: 'v2', metadata: { title: 'First' }, base_metadata: { title: 'Remote' } });
});

it('preserves edits made while conflict resolution is fetching the remote document', async () => {
  let finish!: (value: unknown) => void;
  save.mockRejectedValueOnce(titleConflict()).mockResolvedValueOnce(success('v3'));
  load.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.status).toBe('conflict'));
  let resolution!: Promise<void>;
  act(() => { resolution = result.current.resolveConflict({ title: 'paperless' }); });
  act(() => result.current.change((draft) => ({ ...draft, title: 'During refresh' })));
  await act(async () => { finish(core('Remote', 'v2')); await resolution; });
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(payload(1)).toMatchObject({ metadata: { title: 'During refresh' }, base_metadata: { title: 'Remote' } });
});

it('requires renewed choices if the remote conflict changes during resolution', async () => {
  save.mockRejectedValueOnce(titleConflict());
  load.mockResolvedValueOnce(core('Remote again', 'v3')).mockResolvedValueOnce(core('Remote again', 'v3'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.status).toBe('conflict'));
  await act(async () => result.current.resolveConflict({ title: 'paperless' }));
  expect(result.current.status).toBe('conflict');
  expect(result.current.conflict?.conflicts[0].paperless_value).toBe('Remote again');
  expect(result.current.draft?.title).toBe('First');
  await act(async () => result.current.resolveConflict({ title: 'paperless' }));
  expect(result.current.draft?.title).toBe('Remote again');
  expect(save).toHaveBeenCalledTimes(1);
});

it('retains conflict and edit history through a snapshot', async () => {
  let fail!: (reason: unknown) => void;
  save.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
    .mockResolvedValueOnce(success('v3'));
  load.mockResolvedValue(core('Remote', 'v2'));
  const first = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(first.result);
  act(() => first.result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  act(() => first.result.current.change((draft) => ({ ...draft, title: 'Later' })));
  await act(async () => fail(titleConflict()));
  const snapshot = first.result.current.snapshot()!;
  first.unmount();
  const second = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  act(() => second.result.current.restore(core('Remote', 'v2'), snapshot));
  expect(second.result.current.status).toBe('conflict');
  await act(async () => second.result.current.resolveConflict({ title: 'paperless' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(payload(1).metadata).toEqual({ title: 'Later' });
});

it('undoes a saved batch without discarding later unsaved edits', async () => {
  save.mockResolvedValueOnce(success('v2')).mockResolvedValueOnce(success('v3')).mockResolvedValueOnce(success('v4'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 30 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.canUndo).toBe(true));
  act(() => {
    result.current.change((draft) => ({ ...draft, title: 'Newer' }));
    result.current.undo();
  });
  await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
  expect(payload(1)).toMatchObject({ metadata: { title: 'Original' }, base_metadata: { title: 'First' } });
  expect(payload(2)).toMatchObject({ metadata: { title: 'Newer' }, base_metadata: { title: 'Original' } });
  await waitFor(() => expect(result.current.unsaved).toBe(false));
  expect(result.current.draft?.title).toBe('Newer');
});

it.each([422, 409])('preserves a rejected undo and later edits after HTTP %i', async (status) => {
  let rejectUndo!: (reason: unknown) => void;
  save.mockResolvedValueOnce(success('v2'))
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectUndo = reject; }))
    .mockResolvedValueOnce(success('v3'))
    .mockResolvedValueOnce(success('v4'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.canUndo).toBe(true));
  act(() => result.current.undo());
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  act(() => result.current.change((draft) => ({ ...draft, title: 'Later' })));
  await act(async () => rejectUndo(new ApiError('Rejected', status)));
  expect(result.current.status).toBe('error');
  expect(result.current.snapshot()?.uncertain).toBeNull();
  expect(result.current.snapshot()?.pendingUndo).not.toBeNull();
  expect(result.current.draft?.title).toBe('Later');
  await act(async () => result.current.retry());
  await waitFor(() => expect(save).toHaveBeenCalledTimes(4));
  expect(payload(2)).toMatchObject({ metadata: { title: 'Original' }, base_metadata: { title: 'First' } });
  expect(payload(3)).toMatchObject({ metadata: { title: 'Later' }, base_metadata: { title: 'Original' } });
});

it('retains undo intent if snapshot persistence fails', async () => {
  const beforeDispatch = vi.fn().mockImplementationOnce(() => {})
    .mockImplementationOnce(() => { throw new Error('Storage full'); })
    .mockImplementation(() => {});
  save.mockResolvedValueOnce(success('v2')).mockResolvedValueOnce(success('v3'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0, beforeDispatch }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.canUndo).toBe(true));
  act(() => result.current.undo());
  await waitFor(() => expect(result.current.status).toBe('error'));
  expect(result.current.snapshot()?.pendingUndo).not.toBeNull();
  expect(result.current.snapshot()?.uncertain).toBeNull();
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => result.current.retry());
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(payload(1).metadata).toEqual({ title: 'Original' });
});

it('queues undo behind an in-flight save', async () => {
  let finish!: (value: unknown) => void;
  save.mockResolvedValueOnce(success('v2'))
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce(success('v4'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.canUndo).toBe(true));
  act(() => result.current.change((draft) => ({ ...draft, correspondent: '4' })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  act(() => result.current.undo());
  expect(save).toHaveBeenCalledTimes(2);
  await act(async () => finish(success('v3')));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(3));
  expect(payload(2)).toMatchObject({ metadata: { title: 'Original' }, base_metadata: { title: 'First' } });
  await waitFor(() => expect(result.current.unsaved).toBe(false));
  expect(result.current.draft).toMatchObject({ title: 'Original', correspondent: '4' });
});

it('recovers in-flight snapshots without silently resubmitting them', async () => {
  save.mockImplementationOnce(() => new Promise(() => {}));
  load.mockResolvedValue(core());
  const first = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(first.result);
  act(() => first.result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  const snapshot = first.result.current.snapshot()!;
  first.unmount();
  const second = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  act(() => second.result.current.restore(core('Other', 'v9'), snapshot));
  expect(second.result.current.expectedModified).toBe('v1');
  await act(async () => second.result.current.retry());
  expect(second.result.current.error).toMatch(/may still complete/);
  expect(save).toHaveBeenCalledTimes(1);
});

it('cannot bypass an unresolved request by clearing or reinitializing the same hook', async () => {
  save.mockRejectedValueOnce(new Error('Connection lost'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  const cleanSnapshot = result.current.snapshot()!;
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.status).toBe('error'));
  const uncertainSnapshot = result.current.snapshot()!;
  act(() => result.current.clear());
  expect(() => init(result)).toThrow(/completion cannot be proven/);
  expect(() => act(() => result.current.restore(core(), cleanSnapshot))).toThrow(/completion cannot be proven/);
  act(() => result.current.restore(core(), uncertainSnapshot));
  await act(async () => result.current.retry());
  expect(result.current.unsaved).toBe(true);
  expect(save).toHaveBeenCalledTimes(1);
});

it('uses the latest identifier class and incorporates an externally saved tag', async () => {
  save.mockResolvedValue(success('v2'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 20 }));
  init(result);
  act(() => {
    result.current.addSavedTag(42, 2);
    result.current.change((draft) => ({ ...draft, customFields: { ...draft.customFields, '3': 'chosen' } }));
    result.current.setIdentifierClass('policy');
  });
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(payload(0).metadata).toEqual({ custom_fields: [{ field: 3, value: 'chosen', identifier_class: 'policy' }] });
  expect(payload(0).base_metadata).toEqual({ custom_fields: [{ field: 3, value: 'stored' }] });
  expect(result.current.storedBaseline?.tags).toEqual(['1', '2']);
});

it('warns that a class-only change cannot be stored without saving a recovered identifier', async () => {
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.setIdentifierClass('policy'));
  expect(result.current.identifierClass).toBe('policy');
  expect(result.current.postSaveWarning).toMatch(/does not store the identifier type separately/);
  expect(result.current.draft?.customFields['3']).toBe('recovered');
  expect(result.current.storedBaseline?.customFields['3']).toBe('stored');
  expect(result.current.unsaved).toBe(false);
  expect(save).not.toHaveBeenCalled();
});

it('surfaces the unsupported class-only change made during an identifier save', async () => {
  let finish!: (value: unknown) => void;
  save.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, customFields: { ...draft.customFields, '3': 'chosen' } })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  act(() => result.current.setIdentifierClass('policy'));
  await act(async () => finish(success('v2')));
  expect(result.current.postSaveWarning).toMatch(/type-only change cannot be saved/);
  expect(payload(0).metadata.custom_fields?.[0].identifier_class).toBe('service_account');
  expect(result.current.identifierClass).toBe('policy');
  expect(result.current.storedBaseline?.customFields['3']).toBe('chosen');
  expect(save).toHaveBeenCalledTimes(1);
});

it('warns when the identifier type changes after an identifier was saved', async () => {
  save.mockResolvedValueOnce(success('v2'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, customFields: { ...draft.customFields, '3': 'chosen' } })));
  await waitFor(() => expect(result.current.storedBaseline?.customFields['3']).toBe('chosen'));
  act(() => result.current.setIdentifierClass('policy'));
  expect(result.current.postSaveWarning).toMatch(/type-only change cannot be saved/);
  expect(result.current.snapshot()?.uncertain).toBeNull();
  expect(save).toHaveBeenCalledTimes(1);
});

it('blocks edits and recovered drafts from autosaving when writes are disabled', async () => {
  const first = renderHook(() => useMetadataAutosave({ debounceMs: 1000 }));
  init(first.result);
  act(() => {
    first.result.current.setIdentifierClass('policy');
    first.result.current.change((draft) => ({ ...draft, title: 'Edited' }));
  });
  const snapshot = first.result.current.snapshot()!;
  first.unmount();
  const disabled = { ...core(), write_enabled: false };
  const second = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  act(() => second.result.current.restore(disabled, snapshot));
  expect(second.result.current.identifierClass).toBe('policy');
  expect(second.result.current.error).toMatch(/writes are disabled/);
  await act(async () => second.result.current.retry());
  act(() => second.result.current.change((draft) => ({ ...draft, title: 'Still edited' })));
  expect(second.result.current.unsaved).toBe(true);
  expect(second.result.current.status).toBe('error');
  expect(save).not.toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();
});

it('rejects invalid snapshots before replacing the active session', () => {
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  const snapshot = result.current.snapshot()!;
  const invalid = { ...snapshot, draft: { ...snapshot.draft, tags: ['not-an-id'] } };
  expect(() => act(() => result.current.restore(core(), invalid))).toThrow(/Invalid/);
  expect(result.current.draft?.title).toBe('Original');
  expect(save).not.toHaveBeenCalled();
});

it('reconciles unrelated fields before advancing a recovered revision', async () => {
  const first = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(first.result);
  act(() => first.result.current.change((draft) => ({ ...draft, correspondent: '4' })));
  const snapshot = first.result.current.snapshot()!;
  first.unmount();
  const remote = core('Remote title', 'v2');
  load.mockResolvedValue(remote);
  save.mockResolvedValue(success('v3'));
  const second = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  act(() => second.result.current.restore(remote, snapshot));
  expect(save).not.toHaveBeenCalled();
  await act(async () => second.result.current.retry());
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  expect(second.result.current.draft?.title).toBe('Remote title');
  expect(second.result.current.storedBaseline?.title).toBe('Remote title');
  expect(payload(0)).toMatchObject({ expected_modified: 'v2', metadata: { correspondent: 4 } });
  expect(second.result.current.draft?.customFields['3']).toBe('recovered');
});

it('supplies only selections captured for each saved batch to the callback', async () => {
  let finish!: (value: unknown) => void;
  const selection = { source: 'paperless_ml' as const, key: 'first' };
  let selections = [selection];
  const onSaved = vi.fn((_result, sent: IntakeSavePayload) => {
    const included = new Set(sent.suggestion_selections?.map((item) => item.key));
    selections = selections.filter((item) => !included.has(item.key));
  });
  save.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0, getSuggestionSelections: () => selections, onSaved }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  selections = [...selections, { source: 'paperless_ml', key: 'later' }];
  await act(async () => finish(success('v2')));
  expect(onSaved).toHaveBeenCalledOnce();
  expect(payload(0).suggestion_selections).toEqual([selection]);
  expect(selections.map((item) => item.key)).toEqual(['later']);
});

it('surfaces a callback exception without making a confirmed write uncertain', async () => {
  const onSaved = vi.fn(() => { throw new ApiError('Selection update failed', 409); });
  save.mockResolvedValueOnce(success('v2')).mockResolvedValueOnce(success('v3'));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0, onSaved }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(result.current.postSaveWarning).toMatch(/Metadata was saved.*Selection update failed/));
  expect(result.current.status).toBe('ready');
  expect(result.current.unsaved).toBe(false);
  expect(result.current.storedBaseline?.title).toBe('First');
  expect(result.current.lastSavedModified).toBe('v2');
  expect(result.current.canUndo).toBe(true);
  expect(result.current.snapshot()?.uncertain).toBeNull();
  await act(async () => result.current.retry());
  expect(save).toHaveBeenCalledTimes(1);
  act(() => result.current.change((draft) => ({ ...draft, title: 'Second' })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  expect(payload(1).base_metadata).toEqual({ title: 'First' });
  expect(result.current.snapshot()?.uncertain).toBeNull();
  act(() => result.current.dismissPostSaveWarning());
  expect(result.current.postSaveWarning).toBe('');
});

it('surfaces asynchronous callback rejection and retains it in a recovery snapshot', async () => {
  const onSaved = vi.fn(async () => { throw new Error('Notification failed'); });
  save.mockResolvedValueOnce(success('v2'));
  const first = renderHook(() => useMetadataAutosave({ debounceMs: 0, onSaved }));
  init(first.result);
  act(() => first.result.current.change((draft) => ({ ...draft, title: 'First' })));
  await waitFor(() => expect(first.result.current.postSaveWarning).toMatch(/Metadata was saved.*Notification failed/));
  expect(first.result.current.snapshot()?.uncertain).toBeNull();
  expect(first.result.current.unsaved).toBe(false);
  const snapshot = first.result.current.snapshot()!;
  first.unmount();
  const second = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  act(() => second.result.current.restore(core('First', 'v2'), snapshot));
  expect(second.result.current.postSaveWarning).toMatch(/Notification failed/);
  expect(save).toHaveBeenCalledTimes(1);
});

it('keeps a concurrently saved tag from being assumed included in an in-flight tag write', async () => {
  let finish!: (value: unknown) => void;
  save.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const { result } = renderHook(() => useMetadataAutosave({ debounceMs: 0 }));
  init(result);
  act(() => result.current.change((draft) => ({ ...draft, tags: ['1', '3'] })));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  act(() => result.current.addSavedTag(42, 2));
  await act(async () => finish(success('v2')));
  expect(result.current.status).toBe('error');
  expect(result.current.snapshot()?.uncertain).toBeNull();
  expect(result.current.draft?.tags).toEqual(['1', '3', '2']);
  expect(save).toHaveBeenCalledTimes(1);
});
