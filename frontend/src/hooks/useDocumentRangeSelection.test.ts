import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useDocumentRangeSelection } from './useDocumentRangeSelection';

describe('useDocumentRangeSelection', () => {
  it('uses the visible order in either direction and preserves hidden selections', () => {
    const { result } = renderHook(() => useDocumentRangeSelection<number>());
    const visible = [3, 2, 1];
    let selected = result.current(1, true, { shiftKey: false }, visible, new Set([9]));
    selected = result.current(3, true, { shiftKey: true }, visible, selected);
    expect([...selected].sort()).toEqual([1, 2, 3, 9]);
    selected = result.current(3, false, { shiftKey: true }, visible, selected);
    expect([...selected]).toEqual([9]);
    selected = result.current(2, true, { shiftKey: true }, [2, 3], selected);
    expect([...selected]).toEqual([9, 2]);
  });
});
