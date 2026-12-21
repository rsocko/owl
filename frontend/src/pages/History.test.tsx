import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import History, {
  computeMatchRates,
  computeConfidence,
  formatShortDate,
  parseApiDate,
  rateClass,
  summarizeActionQueueRun,
} from './History';

vi.mock('../lib/api', () => ({
  endpoints: {
    eob: { runs: vi.fn().mockResolvedValue({ runs: [] }) },
    actionQueue: { status: vi.fn().mockResolvedValue({ status: 'idle' }) },
    relationships: { projectionSyncRuns: vi.fn().mockResolvedValue({ runs: [{
      id: 'sync-1',
      started_at: '2026-12-21T19:00:00Z',
      finished_at: '2026-12-21T19:01:00Z',
      status: 'completed',
      attempted: 2,
      succeeded: 1,
      failed: 1,
      remaining: 1,
      items: [],
    }] }) },
  },
}));

it('lists relationship sync history and links to the recorded attempt', async () => {
  render(<MemoryRouter><History /></MemoryRouter>);
  expect(await screen.findByText('Paperless relationship sync')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('radio', { name: /Relationship sync/ }));
  expect(screen.getByText('Completed with failures')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Open view/ }))
    .toHaveAttribute('href', '/actions/operations?sync=sync-1');
});

/* ================================================================
 * Unit tests for History page pure helper functions
 * ================================================================ */

describe('rateClass', () => {
  it('returns "excellent" for rates >= 90', () => {
    expect(rateClass(90)).toBe('excellent');
    expect(rateClass(100)).toBe('excellent');
    expect(rateClass(95)).toBe('excellent');
  });
  it('returns "good" for rates 75-89', () => {
    expect(rateClass(75)).toBe('good');
    expect(rateClass(89)).toBe('good');
  });
  it('returns "fair" for rates 50-74', () => {
    expect(rateClass(50)).toBe('fair');
    expect(rateClass(74)).toBe('fair');
  });
  it('returns "poor" for rates < 50', () => {
    expect(rateClass(0)).toBe('poor');
    expect(rateClass(49)).toBe('poor');
  });
});

describe('formatShortDate', () => {
  it('formats a valid ISO date to short form', () => {
    const result = formatShortDate('2026-03-15T10:00:00Z');
    expect(result).toMatch(/Mar/);
    expect(result).toMatch(/15/);
  });

  describe('parseApiDate', () => {
    it('treats legacy timestamps without an offset as UTC', () => {
      expect(parseApiDate('2026-10-16T02:49:03').toISOString())
        .toBe('2026-10-16T02:49:03.000Z');
    });

    it('preserves timestamps that already include an offset', () => {
      expect(parseApiDate('2026-10-15T22:49:03-04:00').toISOString())
        .toBe('2026-10-16T02:49:03.000Z');
    });
  });
  it('returns the raw string for an invalid date', () => {
    expect(formatShortDate('not-a-date')).toBe('not-a-date');
  });
});

describe('computeMatchRates', () => {
  it('returns empty array for empty input', () => {
    expect(computeMatchRates([])).toEqual([]);
  });
  it('skips runs with zero documents_scanned', () => {
    const runs = [
      { id: 1, documents_scanned: 0, matches_found: 0, started_at: '2026-01-01T00:00:00Z' },
      { id: 2, documents_scanned: null, matches_found: 5, started_at: '2026-01-02T00:00:00Z' },
    ];
    expect(computeMatchRates(runs)).toEqual([]);
  });
  it('computes correct match rates', () => {
    const runs = [
      { id: 1, documents_scanned: 100, matches_found: 85, started_at: '2026-03-01T00:00:00Z' },
      { id: 2, documents_scanned: 50, matches_found: 45, started_at: '2026-04-01T00:00:00Z' },
    ];
    const result = computeMatchRates(runs);
    expect(result).toHaveLength(2);
    expect(result[0].rate).toBe(85);
    expect(result[1].rate).toBe(90);
    expect(result[0].runId).toBe(1);
  });
  it('handles null matches_found as 0', () => {
    const runs = [{ id: 1, documents_scanned: 100, matches_found: null, started_at: '2026-01-01T00:00:00Z' }];
    const result = computeMatchRates(runs);
    expect(result[0].rate).toBe(0);
  });
  it('uses run id as label when started_at is missing', () => {
    const runs = [{ id: 42, documents_scanned: 10, matches_found: 5 }];
    const result = computeMatchRates(runs);
    expect(result[0].label).toBe('#42');
  });
});

describe('computeConfidence', () => {
  it('returns empty array for empty input', () => {
    expect(computeConfidence([])).toEqual([]);
  });
  it('skips runs with all-zero confidence', () => {
    const runs = [
      { id: 1, high_confidence: 0, medium_confidence: 0, low_confidence: 0, started_at: '2026-01-01T00:00:00Z' },
    ];
    expect(computeConfidence(runs)).toEqual([]);
  });
  it('computes correct confidence breakdown', () => {
    const runs = [
      { id: 1, high_confidence: 10, medium_confidence: 5, low_confidence: 2, started_at: '2026-03-01T00:00:00Z' },
    ];
    const result = computeConfidence(runs);
    expect(result).toHaveLength(1);
    expect(result[0].high).toBe(10);
    expect(result[0].medium).toBe(5);
    expect(result[0].low).toBe(2);
    expect(result[0].total).toBe(17);
  });
  it('handles null confidence values as 0', () => {
    const runs = [
      { id: 1, high_confidence: 5, medium_confidence: null, low_confidence: null, started_at: '2026-01-01T00:00:00Z' },
    ];
    const result = computeConfidence(runs);
    expect(result).toHaveLength(1);
    expect(result[0].high).toBe(5);
    expect(result[0].medium).toBe(0);
    expect(result[0].low).toBe(0);
    expect(result[0].total).toBe(5);
  });
});

describe('summarizeActionQueueRun', () => {
  it('reports run-specific document outcomes', () => {
    expect(summarizeActionQueueRun({
      documents_scanned: 19,
      skipped: 3,
      outcomes: {
        action_required: 11,
        no_action: 4,
        needs_review: 2,
        unreadable: 1,
        failed: 1,
      },
    })).toEqual({
      summary: '19 docs scanned · 11 require action · 4 no action',
      metrics: '2 needs review · 1 unreadable · 1 failed · 3 skipped',
    });
  });

  it('describes previews without implying documents were scanned', () => {
    expect(summarizeActionQueueRun({ would_process: 25 })).toEqual({
      summary: '25 docs would be scanned',
      metrics: 'Preview only · no outcomes determined',
    });
  });

  it('supports results from older servers', () => {
    expect(summarizeActionQueueRun({ processed: 7, no_action: 2, failed: 1, skipped: 4 }))
      .toEqual({
        summary: '10 docs scanned · 7 require action · 2 no action',
        metrics: '0 needs review · 0 unreadable · 1 failed · 4 skipped',
      });
  });
});
