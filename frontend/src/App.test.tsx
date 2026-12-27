import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanonicalActionRedirect } from './App';
import { endpoints } from './lib/api';
import { canonicalActionTarget } from './lib/canonicalAction';
import { legacyOcrQueueTarget } from './lib/ocrNavigation';
import { legacySourceTarget } from './lib/routeTargets';

describe('CanonicalActionRedirect', () => {
  afterEach(() => vi.restoreAllMocks());

  function renderAction(id: string) {
    render(
      <MemoryRouter initialEntries={[`/actions/${id}`]}>
        <Routes>
          <Route path="/actions/:actionId" element={<CanonicalActionRedirect />} />
          <Route path="/actions" element={<div>Queue destination</div>} />
          <Route path="/needs-review" element={<div>Review destination</div>} />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('looks up an action and opens its queue destination', async () => {
    const lookup = vi.spyOn(endpoints.actionQueue, 'action').mockResolvedValue({ id: 306, status: 'completed' });
    renderAction('306');
    expect(await screen.findByText('Queue destination')).toBeInTheDocument();
    expect(lookup).toHaveBeenCalledWith('306');
  });

  it('opens the current review item when an action needs review', async () => {
    vi.spyOn(endpoints.actionQueue, 'action').mockResolvedValue({
      id: 306, review_state: 'needs_review', needs_review_url: '#/needs-review?item=abc',
    });
    renderAction('306');
    expect(await screen.findByText('Review destination')).toBeInTheDocument();
  });

  it('explains unavailable actions and offers the queue', async () => {
    vi.spyOn(endpoints.actionQueue, 'action').mockRejectedValue(new Error('not found'));
    renderAction('999');
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be found or is unavailable');
    expect(screen.getByRole('link', { name: 'Open Action Queue' })).toHaveAttribute('href', '/actions');
  });

  it('rejects invalid action IDs without calling the API', async () => {
    const lookup = vi.spyOn(endpoints.actionQueue, 'action');
    renderAction('invalid');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(lookup).not.toHaveBeenCalled();
  });
});

describe('canonicalActionTarget', () => {
  it('routes actions needing review to their current review item', () => {
    expect(canonicalActionTarget({
      id: 306,
      status: 'pending',
      review_state: 'needs_review',
      needs_review_url: '#/needs-review?type=action_classification&item=1f3ad1a053e2',
    })).toBe('/needs-review?type=action_classification&item=1f3ad1a053e2');
  });

  describe('legacyOcrQueueTarget', () => {
    it('redirects the standalone OCR queue into filtered Needs Review', () => {
      expect(legacyOcrQueueTarget('?review_status=FAILED&resolved=false&correspondent=9')).toBe(
        '/needs-review?type=ocr_quality_review&ocr_review_status=FAILED&status=pending&q=9',
      );
    });
  });

  it('routes ready actions to the Action Queue by durable identity', () => {
    expect(canonicalActionTarget({
      id: 306,
      status: 'pending',
      review_state: 'ready',
      needs_review_url: null,
    })).toBe('/actions?action=306&status=pending');
  });

  it('redirects legacy correspondent URLs to the workspace and directory', () => {
    expect(legacySourceTarget('41', '?mode=review')).toBe('/correspondents-home/41?mode=review');
    expect(legacySourceTarget(undefined, '?q=bank')).toBe('/correspondents-home?q=bank');
  });
});
