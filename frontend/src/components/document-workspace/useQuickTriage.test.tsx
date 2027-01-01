import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError, endpoints } from '../../lib/api';
import useQuickTriage from './useQuickTriage';

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return {
    ...actual,
    endpoints: { intake: { quickTriage: vi.fn(), saveQuickTriage: vi.fn() } },
  };
});

const load = vi.mocked(endpoints.intake.quickTriage);
const save = vi.mocked(endpoints.intake.saveQuickTriage);

beforeEach(() => {
  load.mockReset().mockResolvedValue({ answers: [], note: '', revision: 0 });
  save.mockReset();
});

it('serializes rapid changes without losing the latest answer', async () => {
  let finish!: (value: { answers: ['pay']; note: string; revision: number }) => void;
  save.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  save.mockResolvedValueOnce({ answers: ['pay', 'statement'], note: '', revision: 2 });
  const { result } = renderHook(() => useQuickTriage(42));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  act(() => result.current.changeAnswers(() => ['pay']));
  act(() => result.current.changeAnswers(() => ['pay', 'statement']));
  expect(result.current.unsaved).toBe(true);
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => finish({ answers: ['pay'], note: '', revision: 1 }));
  await waitFor(() => expect(result.current.unsaved).toBe(false));
  expect(save).toHaveBeenLastCalledWith(42, {
    answers: ['pay', 'statement'], touched_answers: ['pay', 'statement'], note: '', expected_revision: 1,
  });
});

it('reconciles an uncertain save before retrying subsequent changes', async () => {
  save.mockRejectedValueOnce(new Error('Connection lost'));
  load.mockResolvedValueOnce({ answers: [], note: '', revision: 0 })
    .mockResolvedValueOnce({ answers: ['pay'], touched_answers: ['pay'], note: '', revision: 1 });
  save.mockResolvedValueOnce({ answers: [], note: '', revision: 2 });
  const { result } = renderHook(() => useQuickTriage(42));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  act(() => result.current.changeAnswers(() => ['pay']));
  await waitFor(() => expect(result.current.status).toBe('error'));
  act(() => result.current.changeAnswers(() => []));
  expect(result.current.unsaved).toBe(true);
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => result.current.retry());
  await waitFor(() => expect(result.current.unsaved).toBe(false));
  expect(save).toHaveBeenLastCalledWith(42, { answers: [], touched_answers: ['pay'], note: '', expected_revision: 1 });
});

it('does not overwrite a conflicting edit from another client', async () => {
  save.mockRejectedValueOnce(new ApiError('Changed elsewhere', 409));
  const { result } = renderHook(() => useQuickTriage(42));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  act(() => result.current.changeAnswers(() => ['pay']));
  await waitFor(() => expect(result.current.status).toBe('conflict'));
  expect(result.current.unsaved).toBe(true);
  act(() => result.current.changeAnswers(() => ['statement']));
  expect(save).toHaveBeenCalledTimes(1);
});

it('retries loading without permitting edits to an unknown draft', async () => {
  load.mockRejectedValueOnce(new Error('Connection lost'))
    .mockResolvedValueOnce({ answers: ['series'], note: '', revision: 1 });
  const { result } = renderHook(() => useQuickTriage(42));
  await waitFor(() => expect(result.current.status).toBe('error'));
  act(() => result.current.changeAnswers(() => ['pay']));
  expect(save).not.toHaveBeenCalled();
  await act(async () => result.current.retry());
  await waitFor(() => expect(result.current.loaded).toBe(true));
  expect(result.current.draft.answers).toEqual(['series']);
});

it('stops reconciliation when the saved version changed elsewhere', async () => {
  save.mockRejectedValueOnce(new Error('Connection lost'));
  load.mockResolvedValueOnce({ answers: [], note: '', revision: 0 })
    .mockResolvedValueOnce({ answers: ['statement'], note: '', revision: 1 });
  const { result } = renderHook(() => useQuickTriage(42));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  act(() => result.current.changeAnswers(() => ['pay']));
  await waitFor(() => expect(result.current.status).toBe('error'));
  await act(async () => result.current.retry());
  expect(result.current.status).toBe('conflict');
  expect(result.current.draft.answers).toEqual(['pay']);
  expect(result.current.unsaved).toBe(true);
  expect(save).toHaveBeenCalledTimes(1);
});

it('shows late suggestions without overwriting an operator choice', async () => {
  save.mockImplementation(async (_id, data) => ({ ...data, revision: data.expected_revision + 1 }));
  const { result, rerender } = renderHook(({ suggestions }) => useQuickTriage(42, suggestions), {
    initialProps: { suggestions: [] as Array<'pay' | 'respond'> },
  });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  rerender({ suggestions: ['pay'] });
  expect(result.current.draft.answers).toEqual(['pay']);
  expect(result.current.suggested).toEqual(['pay']);
  expect(save).not.toHaveBeenCalled();
  act(() => result.current.changeAnswers((answers) => answers.filter((answer) => answer !== 'pay')));
  await waitFor(() => expect(result.current.unsaved).toBe(false));
  expect(save).toHaveBeenLastCalledWith(42, { answers: [], touched_answers: ['pay'], note: '', expected_revision: 0 });
  rerender({ suggestions: [] });
  rerender({ suggestions: ['pay', 'respond'] });
  expect(result.current.draft.answers).toEqual(['respond']);
  expect(result.current.suggested).toEqual(['respond']);
  act(() => result.current.acceptSuggested());
  await waitFor(() => expect(result.current.unsaved).toBe(false));
  expect(result.current.suggested).toEqual([]);
  expect(save).toHaveBeenLastCalledWith(42, { answers: ['respond'], touched_answers: ['pay', 'respond'], note: '', expected_revision: 1 });
});

it('does not reselect an action after the operator chooses nothing', async () => {
  save.mockImplementation(async (_id, data) => ({ ...data, revision: data.expected_revision + 1 }));
  const { result, rerender } = renderHook(({ suggestions }) => useQuickTriage(42, suggestions), {
    initialProps: { suggestions: [] as Array<'pay'> },
  });
  await waitFor(() => expect(result.current.loaded).toBe(true));
  act(() => result.current.changeAnswers(() => ['nothing']));
  await waitFor(() => expect(result.current.unsaved).toBe(false));
  rerender({ suggestions: ['pay'] });
  expect(result.current.draft.answers).toEqual(['nothing']);
  expect(result.current.suggested).toEqual([]);
});

it('does not persist unrelated suggestions when saving an operator answer', async () => {
  save.mockImplementation(async (_id, data) => ({ ...data, revision: data.expected_revision + 1 }));
  const { result } = renderHook(() => useQuickTriage(42, ['pay']));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  act(() => result.current.changeAnswers((answers) => [...answers, 'statement']));
  await waitFor(() => expect(result.current.unsaved).toBe(false));
  expect(result.current.draft.answers).toEqual(['statement', 'pay']);
  expect(result.current.suggested).toEqual(['pay']);
  expect(save).toHaveBeenLastCalledWith(42, {
    answers: ['statement'], touched_answers: ['statement'], note: '', expected_revision: 0,
  });
});
