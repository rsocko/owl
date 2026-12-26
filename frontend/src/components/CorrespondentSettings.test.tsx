import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CorrespondentSettings from './CorrespondentSettings';
import type { DocumentSource } from '../lib/documentSources';

const mocks = vi.hoisted(() => ({ read: vi.fn(), update: vi.fn(), metadata: vi.fn(), upload: vi.fn(), get: vi.fn(), websiteSettings: vi.fn(), setWebsiteSettings: vi.fn(), website: vi.fn(), startWebsite: vi.fn(), applyWebsite: vi.fn() }));
vi.mock('@rsocko/icon-picker', () => ({ IconPicker: () => <div>External picker loaded</div> }));
vi.mock('../lib/api', () => ({
  ApiError: class extends Error {
    status: number;
    details?: unknown;
    constructor(message: string, status: number, details?: unknown) {
      super(message);
      this.status = status;
      this.details = details;
    }
  },
  endpoints: { documentSources: { paperlessSettings: mocks.read, updatePaperlessSettings: mocks.update, setMetadata: mocks.metadata, uploadCustomIcon: mocks.upload, get: mocks.get, websiteLookupSettings: mocks.websiteSettings, setWebsiteLookupSettings: mocks.setWebsiteSettings, websiteLookup: mocks.website, startWebsiteLookup: mocks.startWebsite, applyWebsiteLookup: mocks.applyWebsite } },
}));

const source: DocumentSource = {
  correspondent_id: 7, current_name: 'Harbor Bank', review_state: 'resolved',
  disposition: 'expectations_configured', lifecycle: 'active', reopen_reasons: [], aliases: [],
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};
const paperless = { name: 'Harbor Bank', match: '', matching_algorithm: 6, is_insensitive: true, revision: 'r1', writes_enabled: true };

function renderSettings(item = source) {
  const onSaved = vi.fn();
  const onReload = vi.fn();
  const rendered = render(<MemoryRouter><CorrespondentSettings key={item.correspondent_id} source={item} onSaved={onSaved} onReload={onReload} /></MemoryRouter>);
  return { ...rendered, onSaved, onReload };
}
async function edit() {
  await screen.findByText(/Matching: Automatic/);
  fireEvent.click(screen.getByRole('button', { name: 'Edit settings' }));
}

beforeEach(() => {
  mocks.read.mockReset().mockResolvedValue(paperless);
  mocks.update.mockReset().mockResolvedValue({ ...paperless, name: 'Updated Bank', revision: 'r2' });
  mocks.metadata.mockReset().mockResolvedValue({ ...source, category: 'Utilities', updated_at: '2026-01-02T00:00:00Z' });
  mocks.upload.mockReset().mockResolvedValue({ ...source, icon: 'upload', updated_at: '2026-01-02T00:00:00Z' });
  mocks.get.mockReset().mockResolvedValue({ ...source, current_name: 'Updated Bank' });
  mocks.websiteSettings.mockReset().mockResolvedValue({ enabled: false });
  mocks.setWebsiteSettings.mockReset().mockResolvedValue({ enabled: true });
  mocks.website.mockReset().mockResolvedValue(null);
  mocks.startWebsite.mockReset().mockResolvedValue({});
  mocks.applyWebsite.mockReset().mockResolvedValue({ ...source, icon: 'upload' });
});

describe('Correspondent settings', () => {
  it('reviews website suggestions without replacing an existing icon', async () => {
    mocks.website.mockResolvedValue({ id: 'lookup', website_url: 'https://example.com', status: 'ready', site_title: 'Example', category: 'Finance', has_icon: true, warning: null, error: null });
    const { onSaved } = renderSettings({ ...source, website_url: 'https://example.com' });
    fireEvent.click(screen.getByText('Website metadata lookup'));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Automatically look up/ }));
    await waitFor(() => expect(mocks.setWebsiteSettings).toHaveBeenCalledWith(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Use website icon' }));
    await waitFor(() => expect(mocks.applyWebsite).toHaveBeenCalledWith(7, { lookup_id: 'lookup', expected_updated_at: source.updated_at, use_icon: true, use_category: false }));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ icon: 'upload' }));
  });

  it('blocks website icon replacement when an icon is already set', async () => {
    mocks.website.mockResolvedValue({ id: 'lookup', website_url: 'https://example.com', status: 'ready', site_title: null, category: null, has_icon: true, warning: null, error: null });
    renderSettings({ ...source, website_url: 'https://example.com', icon: 'lucide:building' });
    fireEvent.click(screen.getByText('Website metadata lookup'));
    expect(await screen.findByRole('button', { name: 'Use website icon' })).toBeDisabled();
    expect(screen.getByText('Your existing icon will not be replaced.')).toBeInTheDocument();
  });
  it('only mounts the external picker after informed consent', async () => {
    renderSettings();
    await edit();
    fireEvent.click(screen.getByRole('button', { name: 'Choose icon' }));
    expect(screen.getByText(/do not enter correspondent names or private data/)).toBeInTheDocument();
    expect(screen.queryByText('External picker loaded')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue to external icon picker' }));
    expect(screen.getByText('External picker loaded')).toBeInTheDocument();
  });

  it('saves an uploaded icon separately while retaining other draft changes', async () => {
    const { onSaved, container } = renderSettings();
    await edit();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'Utilities' } });
    const file = new File(['image'], 'icon.png', { type: 'image/png' });
    fireEvent.change(screen.getByLabelText('Custom icon'), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload icon now' }));
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledWith(7, source.updated_at, file));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ icon: 'upload' }));
    expect(screen.getByLabelText('Category')).toHaveValue('Utilities');
    expect(screen.getByRole('status')).toHaveTextContent('Other changes still need to be saved');
    expect(container.querySelector('img')).toHaveAttribute('src', expect.stringContaining('/api/sources/7/custom-icon'));
  });

  it('rejects icons over 1 MB without uploading', async () => {
    renderSettings();
    await edit();
    const file = new File([new Uint8Array(1024 * 1024 + 1)], 'big.png', { type: 'image/png' });
    fireEvent.change(screen.getByLabelText('Custom icon'), { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload icon now' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no larger than 1 MB');
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('discards unsaved Paperless changes on cancel', async () => {
    renderSettings();
    await edit();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit settings' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Harbor Bank');
  });

  it('saves Paperless changes with a revision and refreshes the source', async () => {
    const { onSaved } = renderSettings();
    await edit();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Updated Bank' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith(7, { name: 'Updated Bank', match: '', matching_algorithm: 6, is_insensitive: true, expected_revision: 'r1' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Correspondent settings saved');
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ current_name: 'Updated Bank' }));
  });

  it('preserves local success and requires a Paperless reload after an uncertain write', async () => {
    mocks.update.mockRejectedValue(new Error('Connection lost'));
    renderSettings();
    await edit();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'Utilities' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Updated Bank' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('OWL settings were saved. Paperless settings could not be confirmed');
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reload Paperless settings (discard Paperless draft)' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save settings' })).toBeEnabled());
    expect(screen.getByLabelText('Name')).toHaveValue('Harbor Bank');
  });

  it('reports a confirmed Paperless save when the subsequent OWL read fails', async () => {
    mocks.get.mockRejectedValue(new Error('Offline'));
    renderSettings();
    await edit();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Updated Bank' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Paperless settings were saved, but OWL could not refresh');
    expect(screen.getByRole('button', { name: 'Reload correspondent (discard draft)' })).toBeInTheDocument();
  });

  it('directs the user to sync when Paperless saved but the server could not update OWL', async () => {
    const { ApiError } = await import('../lib/api');
    mocks.update.mockRejectedValue(new ApiError('Sync failed', 502, { detail: { code: 'paperless_saved_local_sync_failed' } }));
    renderSettings();
    await edit();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Updated Bank' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Paperless settings were saved');
    expect(screen.getByRole('link', { name: 'Open Correspondents to sync' })).toHaveAttribute('href', '/correspondents-home');
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  });

  it('permits local edits when Paperless writes are disabled', async () => {
    mocks.read.mockResolvedValue({ ...paperless, writes_enabled: false });
    renderSettings();
    await edit();
    expect(screen.getByLabelText('Name')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'Utilities' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledOnce());
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('lets the user correct a rejected local value without discarding the draft', async () => {
    const { ApiError } = await import('../lib/api');
    mocks.metadata.mockRejectedValueOnce(new ApiError('Invalid icon', 422));
    renderSettings();
    await edit();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'Utilities' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('OWL rejected these settings');
    expect(screen.getByLabelText('Category')).toHaveValue('Utilities');
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeEnabled();
  });

  it('ignores a previous correspondent’s delayed Paperless response', async () => {
    let resolveFirst!: (value: typeof paperless) => void;
    mocks.read.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; })).mockResolvedValueOnce({ ...paperless, name: 'Other Bank', matching_algorithm: 0 });
    const { rerender } = renderSettings();
    const other = { ...source, correspondent_id: 8, current_name: 'Other Bank' };
    rerender(<MemoryRouter><CorrespondentSettings key={8} source={other} onSaved={vi.fn()} onReload={vi.fn()} /></MemoryRouter>);
    await screen.findByText(/Matching: Disabled/);
    resolveFirst(paperless);
    await waitFor(() => expect(screen.getByText(/Matching: Disabled/)).toBeInTheDocument());
    expect(screen.queryByText(/Matching: Automatic/)).not.toBeInTheDocument();
  });
});
