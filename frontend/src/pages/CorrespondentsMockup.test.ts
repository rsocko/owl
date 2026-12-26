/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const fixtureRoot = resolve(process.cwd(), '..', 'mockups', 'sources-expectations');
const html = readFileSync(resolve(fixtureRoot, 'correspondents.html'), 'utf8');
const script = readFileSync(resolve(fixtureRoot, 'correspondents.js'), 'utf8');

function prototype(search = '') {
  const page = new DOMParser().parseFromString(html, 'text/html');
  const runtime: {
    linkedActivitySeries: (id: string, event: { assignment: string; seriesId?: string; label?: string }) => { id: string } | undefined;
  } = new Function('document', 'window', `${script}\nreturn { linkedActivitySeries };`)(page, { location: { search }, scrollTo: vi.fn() });
  const input = (id: string, value: string) => {
    const field = page.getElementById(id) as HTMLInputElement;
    field.value = value;
    field.dispatchEvent(new Event(id === 'search' ? 'input' : 'change', { bubbles: true }));
  };
  const names = () => Array.from(page.querySelectorAll('[data-source-id]'), (row) => row.getAttribute('data-source-id'));
  return { page, runtime, input, names };
}

describe('Correspondents interactive prototype', () => {
  it('aligns only explicit same-source series links and separates unassigned from unknown activity', () => {
    const { page, runtime } = prototype();
    const checking = page.querySelector('[data-series-id="checking"]')!;
    expect(checking.textContent).toContain('Checking statement');
    expect(checking.textContent).not.toContain('Payment receipt recorded');
    expect(page.querySelector('[data-source-id="harbor"] .correspondent-activity')?.textContent).toContain('Unassigned to a series');
    expect(page.querySelector('[data-source-id="harbor"] .correspondent-activity')?.textContent).toContain('Series linkage unknown / incomplete');
    expect(page.querySelector('[data-source-id="harbor"] .correspondent-activity')?.textContent).toContain('Imported receipt');
    expect(page.querySelector('[data-source-id="energy"] .correspondent-activity')?.textContent).toContain('Series linkage unknown / incomplete');
    expect(page.querySelector('[data-series-id="power"]')?.textContent).not.toContain('Invoice received');
    expect(runtime.linkedActivitySeries('harbor', { assignment: 'linked', seriesId: 'power' })).toBeUndefined();
    expect(runtime.linkedActivitySeries('harbor', { assignment: 'linked', seriesId: 'missing' })).toBeUndefined();
    expect(runtime.linkedActivitySeries('harbor', { assignment: 'unknown', seriesId: 'checking', label: 'Checking statement' })).toBeUndefined();
  });

  it('filters source review evidence independently of event date, with inclusive boundaries', () => {
    const { input, names } = prototype();
    input('evidence-date', '2026-12-21');
    expect(names()).toEqual(['harbor']);
    input('evidence-date', '2026-12-20');
    expect(names()).toEqual(['harbor', 'energy']);
    input('evidence-date', '');
    input('activity-filter', 'possible_payment');
    input('activity-date', '7');
    expect(names()).toEqual(['energy']);
  });

  it('requires the same event to match type/date and labels older matching context', () => {
    const { input, page, names } = prototype();
    input('activity-filter', 'paid');
    input('activity-date', '7');
    expect(names()).toEqual([]);
    input('activity-filter', 'new_document');
    input('activity-date', 'year');
    expect(names()).toEqual(['harbor', 'energy', 'aaa', 'pine']);
    const renewal = page.querySelector('[data-series-id="renewal"]')!;
    expect(renewal.textContent).toContain('Paid');
    expect(renewal.textContent).toContain('Renewal received');
    expect(renewal.querySelector('.event-match')?.closest('li')?.textContent).toContain('Renewal received');
    expect(page.querySelector('[data-source-id="energy"] .correspondent-activity .event-match')).not.toBeNull();
  });

  it('preserves sorting, category, grouping, search, older history and clearing', () => {
    const { input, names, page } = prototype();
    input('sort-by', 'name');
    expect(names()).toEqual(['aaa', 'harbor', 'energy', 'pine', 'old']);
    input('category-filter', 'Financial');
    input('group-by', 'category');
    expect(names()).toEqual(['harbor', 'old']);
    expect(page.querySelector('.group-row')?.textContent).toContain('Financial / 2 correspondents');
    input('search', '1394');
    expect(names()).toEqual(['harbor']);
    input('evidence-date', '2026-12-25');
    expect(names()).toEqual([]);
    page.getElementById('clear-filters')!.click();
    expect(names()).toEqual(['harbor', 'old', 'pine', 'aaa', 'energy']);
    expect((page.getElementById('group-by') as HTMLSelectElement).value).toBe('category');
    expect((page.getElementById('sort-by') as HTMLSelectElement).value).toBe('name');
  });

  it('opens linked series and activity destinations and keeps Needs Review as the single queue entry', () => {
    const seriesPage = prototype('?route=source&correspondent=harbor&series=checking').page;
    expect(seriesPage.getElementById('source')?.hidden).toBe(false);
    expect(seriesPage.getElementById('review')?.hidden).toBe(false);
    expect(seriesPage.getElementById('review-title')?.textContent).toContain('Checking 4821');
    seriesPage.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(seriesPage.getElementById('review')?.hidden).toBe(true);
    const activityPage = prototype('?route=source&correspondent=energy&activity=1').page;
    expect(activityPage.getElementById('review-title')?.textContent).toContain('Latest document / payment / action evidence');
    expect(activityPage.getElementById('review-body')?.textContent).toContain('not confirmed');
    const { page } = prototype();
    expect(page.querySelector('.nav a')?.getAttribute('href')).toBe('series-coverage-direction.html#needs-review');
    expect(page.querySelector('.nav [data-route="attention"]')).toBeNull();
    expect(page.querySelector('[data-series-id="checking"] a')?.getAttribute('href')).toContain('series=checking');
  });
});
