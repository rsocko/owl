import { describe, expect, it } from 'vitest';
import type { ComparisonAnalysis } from '../../lib/api';
import { comparisonConfidence } from './comparisonConfidence';
import type { ComparisonRow, MetadataState } from './comparisonRows';
import type { IntakeCore } from './documentDetailsModel';

const cell = { saved: null, page: null, text: null, comparable: null, conflict: false };
const row = (key: string, result: ComparisonRow['result'] = 'match'): ComparisonRow => ({
  key, label: key, cells: [{ ...cell }, { ...cell }], result,
});
const core = (id: number): IntakeCore => ({
  document: { id, title: 'Bill', modified: 'rev', correspondent: 1 },
  taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
  preview_url: '', write_enabled: false, analysis: { status: 'not_analyzed', available: false,
    reasons: [], analyzer_version: '', current_source_fingerprint: '' },
});
const metadata: Record<number, MetadataState> = {
  1: { status: 'ready', core: core(1) },
  2: { status: 'ready', core: core(2) },
};
const ai: ComparisonAnalysis = {
  result: { assessment: 'possibly_same', duplicate_confidence: 0.8, image_match: 'identical',
    explanation: '', first: { amount: null, date: null, description: '' },
    second: { amount: null, date: null, description: '' } },
  page_counts: [1, 1], page_limit: 3, analyzed_at: '', corrected_fields: { first: [], second: [] },
};

describe('overall comparison confidence', () => {
  it('keeps basic metadata weak and rewards additional amount and due date evidence', () => {
    const basic = [row('title'), row('date'), row('pages')];
    const basicScore = comparisonConfidence(basic, [1, 2], metadata, 'different', 'different', null).score;
    const strongerScore = comparisonConfidence([...basic, row('amount'), row('due')], [1, 2], metadata, 'different', 'different', null).score;
    expect(basicScore).toBe(37);
    expect(strongerScore).toBe(63);
  });

  it('uses OCR only positively and limits confidence when page counts differ', () => {
    const samePages = [row('title'), row('pages')];
    const without = comparisonConfidence(samePages, [1, 2], metadata, 'different', 'insufficient', null).score;
    const differing = comparisonConfidence(samePages, [1, 2], metadata, 'different', 'different', null).score;
    expect(differing).toBe(without);
    expect(comparisonConfidence(samePages, [1, 2], metadata, 'different', 'same', null).score).toBe(95);
    expect(comparisonConfidence([row('pages', 'differs')], [1, 2], metadata, 'different', 'same', null).score).toBe(60);
    expect(comparisonConfidence([], [1, 2], metadata, 'different', 'same', null).score).toBe(85);
  });

  it('combines AI evidence but limits a different-document verdict', () => {
    const rows = [row('date'), row('pages')];
    const basic = comparisonConfidence(rows, [1, 2], metadata, 'different', 'different', null).score!;
    const withAi = comparisonConfidence(rows, [1, 2], metadata, 'different', 'different', ai);
    expect(withAi.score).toBeGreaterThan(basic);
    expect(withAi.evidence.join(' ')).toContain('not pixel-verified');
    const different: ComparisonAnalysis = { ...ai, result: { ...ai.result, assessment: 'different' } };
    expect(comparisonConfidence(rows, [1, 2], metadata, 'different', 'same', different).score).toBe(35);
    const imageOnly: ComparisonAnalysis = { ...ai, result: { ...ai.result, duplicate_confidence: null } };
    expect(comparisonConfidence([], [1, 2], {}, 'unavailable', 'insufficient', imageOnly).score).toBe(10);
  });

  it('does not count conflicting extracted values as matching evidence', () => {
    const amount = row('amount');
    amount.cells[0].conflict = true;
    const withoutAmount = comparisonConfidence([row('due')], [1, 2], metadata, 'different', 'different', null).score;
    expect(comparisonConfidence([row('due'), amount], [1, 2], metadata, 'different', 'different', null).score).toBe(withoutAmount);
  });

  it('reports insufficient evidence rather than inventing a score', () => {
    expect(comparisonConfidence([], [1, 2], {}, 'unavailable', 'insufficient', null).score).toBeNull();
    expect(comparisonConfidence([], [1, 2], {}, 'same', 'insufficient', null).score).toBe(99);
  });
});
