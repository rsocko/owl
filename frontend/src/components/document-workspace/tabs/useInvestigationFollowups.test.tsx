import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useInvestigationFollowups } from './useInvestigationFollowups';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../../lib/api', () => ({ api: { get: mocks.get, post: mocks.post } }));

describe('useInvestigationFollowups', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.get.mockReset();
    mocks.post.mockReset();
  });

  afterEach(() => vi.useRealTimers());

  it('sends prior conversation and polls the follow-up without replacing the original job', async () => {
    mocks.post.mockResolvedValue({ id: 'followup-1', status: 'queued', answer: null, error: null });
    mocks.get.mockResolvedValue({ id: 'followup-1', status: 'completed', answer: 'Follow-up answer', error: null });
    const { result } = renderHook(() => useInvestigationFollowups('original', vi.fn()));
    await act(async () => {
      await result.current.send('Why?', { question: 'Original question', answer: 'Original answer' });
    });
    expect(mocks.post).toHaveBeenCalledWith('/api/investigations/original/follow-ups', {
      question: 'Why?', history: [{ question: 'Original question', answer: 'Original answer' }],
      provider_consent: true,
    });
    expect(result.current.pending?.question).toBe('Why?');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(mocks.get).toHaveBeenCalledWith(
      '/api/investigations/original/follow-ups/followup-1', expect.any(AbortSignal),
    );
    expect(result.current.turns).toEqual([{ question: 'Why?', answer: 'Follow-up answer' }]);
    expect(result.current.pending).toBeNull();
    await act(async () => {
      await result.current.send('And then?', { question: 'Original question', answer: 'Original answer' });
    });
    expect(mocks.post.mock.lastCall?.[1].history).toEqual([
      { question: 'Original question', answer: 'Original answer' },
      { question: 'Why?', answer: 'Follow-up answer' },
    ]);
  });

  it('hides prior follow-ups and rechecks the report if source access is lost', async () => {
    mocks.post.mockResolvedValue({ id: 'followup-1', status: 'queued', answer: null, error: null });
    mocks.get.mockRejectedValue(Object.assign(new Error('Unavailable'), { status: 404 }));
    const onAccessProblem = vi.fn();
    const { result } = renderHook(() => useInvestigationFollowups('original', onAccessProblem));
    await act(async () => { await result.current.send('Why?', { question: '', answer: 'Answer' }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(result.current.turns).toEqual([]);
    expect(result.current.pending).toBeNull();
    expect(result.current.error).toMatch(/source became unavailable/);
    expect(onAccessProblem).toHaveBeenCalledOnce();
  });

  it('retries transient follow-up polling failures without losing the question', async () => {
    mocks.post.mockResolvedValue({ id: 'followup-1', status: 'queued', answer: null, error: null });
    mocks.get.mockRejectedValueOnce(new Error('Network offline')).mockResolvedValueOnce({
      id: 'followup-1', status: 'completed', answer: 'Recovered', error: null,
    });
    const { result } = renderHook(() => useInvestigationFollowups('original', vi.fn()));
    await act(async () => { await result.current.send('Why?', { question: '', answer: 'Answer' }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(result.current.error).toMatch(/Retrying automatically/);
    expect(result.current.pending?.question).toBe('Why?');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(result.current.error).toBeNull();
    expect(result.current.turns).toEqual([{ question: 'Why?', answer: 'Recovered' }]);
  });

  it('does not attach a late response to a different investigation', async () => {
    let resolve!: (value: object) => void;
    mocks.post.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const { result, rerender } = renderHook(
      ({ id }: { id: string }) => useInvestigationFollowups(id, vi.fn()),
      { initialProps: { id: 'original' } },
    );
    let pending: Promise<boolean>;
    act(() => { pending = result.current.send('Why?', { question: '', answer: 'Answer' }); });
    rerender({ id: 'other' });
    await act(async () => {
      resolve({ id: 'stale', status: 'completed', answer: 'Stale answer', error: null });
      await pending;
    });
    expect(result.current.turns).toEqual([]);
    expect(result.current.pending).toBeNull();
  });

  it('limits resent context to the most recent exchanges that fit the character budget', async () => {
    mocks.post.mockResolvedValue({
      id: 'followup', status: 'completed', answer: 'a'.repeat(9000), error: null,
    });
    const { result } = renderHook(() => useInvestigationFollowups('original', vi.fn()));
    const original = { question: 'Original', answer: 'Original answer' };
    for (let index = 0; index < 4; index += 1) {
      await act(async () => { await result.current.send(`Question ${index}`, original); });
    }
    const history = mocks.post.mock.lastCall?.[1].history as Array<{ question: string; answer: string }>;
    expect(history.map((turn) => turn.question)).toEqual(['Question 1', 'Question 2']);
    expect(history.reduce((total, turn) => total + turn.question.length + turn.answer.length, 0))
      .toBeLessThanOrEqual(24_000);
  });
});
