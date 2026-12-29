import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCorrespondentData, type CorrespondentData } from './correspondentWorkspace';

const mocks = vi.hoisted(() => ({ list: vi.fn(), series: vi.fn(), coverage: vi.fn() }));
vi.mock('./api', () => ({ endpoints: {
  documentSources: { list: mocks.list, series: mocks.series },
  coverage: { list: mocks.coverage },
} }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  mocks.list.mockReset().mockResolvedValue([]);
  mocks.series.mockReset().mockResolvedValue([]);
  mocks.coverage.mockReset().mockResolvedValue([]);
});

describe('useCorrespondentData', () => {
  it('shares concurrent in-flight reads without caching completed inventories', async () => {
    const sources = deferred<CorrespondentData['sources']>();
    const coverage = deferred<CorrespondentData['occurrences']>();
    mocks.list.mockReturnValueOnce(sources.promise);
    mocks.coverage.mockReturnValueOnce(coverage.promise);
    const first = renderHook(useCorrespondentData);
    const second = renderHook(useCorrespondentData);
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.series).toHaveBeenCalledTimes(1);
    expect(mocks.coverage).toHaveBeenCalledTimes(1);
    await act(async () => { sources.resolve([]); });
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    expect(second.result.current.loading).toBe(false);
    expect(first.result.current.coverageLoading).toBe(true);
    await act(async () => { coverage.resolve([]); });
    expect(first.result.current.coverageLoading).toBe(false);
    first.unmount();
    second.unmount();
    const next = renderHook(useCorrespondentData);
    await waitFor(() => expect(next.result.current.coverageLoading).toBe(false));
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
  });

  it('retries with fresh reads and ignores coverage from the superseded request', async () => {
    const oldCoverage = deferred<CorrespondentData['occurrences']>();
    mocks.coverage.mockReturnValueOnce(oldCoverage.promise);
    const hook = renderHook(useCorrespondentData);
    await waitFor(() => expect(hook.result.current.loading).toBe(false));
    const refreshed: CorrespondentData['occurrences'] = [];
    mocks.coverage.mockResolvedValueOnce(refreshed);
    act(() => { hook.result.current.retry(); });
    await waitFor(() => expect(hook.result.current.coverageLoading).toBe(false));
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
    expect(hook.result.current.data?.occurrences).toBe(refreshed);
    await act(async () => { oldCoverage.resolve([]); });
    expect(hook.result.current.data?.occurrences).toBe(refreshed);
  });

  it('reports inventory failures without waiting for coverage', async () => {
    const coverage = deferred<CorrespondentData['occurrences']>();
    mocks.list.mockRejectedValueOnce(new Error('Inventory offline'));
    mocks.coverage.mockReturnValueOnce(coverage.promise);
    const hook = renderHook(useCorrespondentData);
    await waitFor(() => expect(hook.result.current.error).toBe('Inventory offline'));
    expect(hook.result.current.loading).toBe(false);
    await act(async () => { coverage.resolve([]); });
    expect(hook.result.current.data).toBeNull();
  });

  it('shares the refreshed coverage request rather than superseded pre-edit data', async () => {
    const oldCoverage = deferred<CorrespondentData['occurrences']>();
    const newCoverage = deferred<CorrespondentData['occurrences']>();
    mocks.coverage.mockReturnValueOnce(oldCoverage.promise).mockReturnValueOnce(newCoverage.promise);
    const first = renderHook(useCorrespondentData);
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    act(() => { first.result.current.retry(); });
    await waitFor(() => expect(mocks.coverage).toHaveBeenCalledTimes(2));
    await act(async () => { oldCoverage.resolve([]); });
    const next = renderHook(useCorrespondentData);
    await waitFor(() => expect(next.result.current.loading).toBe(false));
    expect(mocks.coverage).toHaveBeenCalledTimes(2);
    expect(next.result.current.coverageLoading).toBe(true);
    await act(async () => { newCoverage.resolve([]); });
    expect(first.result.current.coverageLoading).toBe(false);
    expect(next.result.current.coverageLoading).toBe(false);
  });
});
