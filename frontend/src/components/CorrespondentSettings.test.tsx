import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CorrespondentSettings from './CorrespondentSettings';
import type { DocumentSource } from '../lib/documentSources';

const mocks = vi.hoisted(() => ({ read: vi.fn(), update: vi.fn(), metadata: vi.fn(), upload: vi.fn(), get: vi.fn(), websiteSettings: vi.fn(), setWebsiteSettings: vi.fn(), website: vi.fn(), startWebsite: vi.fn(), applyWebsite: vi.fn(), searchLogo: vi.fn(), categoryTags: vi.fn(), createTag: vi.fn() }));
const githubIconUrl = 'https://cdn.jsdelivr.net/npm/simple-icons@v16/icons/github.svg';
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
  endpoints: {
    documentSources: { paperlessSettings: mocks.read, updatePaperlessSettings: mocks.update, setMetadata: mocks.metadata, uploadCustomIcon: mocks.upload, get: mocks.get, websiteLookupSettings: mocks.websiteSettings, setWebsiteLookupSettings: mocks.setWebsiteSettings, websiteLookup: mocks.website, startWebsiteLookup: mocks.startWebsite, applyWebsiteLookup: mocks.applyWebsite, searchLogo: mocks.searchLogo },
    sourceCategoryTags: { get: mocks.categoryTags },
    intake: { createTaxonomy: mocks.createTag },
  },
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
const categoryInput = () => screen.getByRole('combobox', { name: 'Category' });
const shownCategory = () => document.querySelector('.tag-select__single-value');
function typeCategory(name: string) {
  fireEvent.change(categoryInput(), { target: { value: name } });
  fireEvent.click(screen.getByRole('option', { name: `Use “${name}” as category` }));
}
function pickTag(search: string, option: RegExp) {
  fireEvent.change(categoryInput(), { target: { value: search } });
  fireEvent.click(screen.getByRole('option', { name: option }));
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
  mocks.searchLogo.mockReset().mockResolvedValue({ image: btoa('image') });
  mocks.categoryTags.mockReset().mockResolvedValue({ tag_ids: [2], tags: [{ id: 2, name: 'Medical' }], available: true });
  mocks.createTag.mockReset().mockResolvedValue({ value: { id: 3, name: 'Utilities' } });
});

afterEach(() => vi.unstubAllGlobals());

function openIconPicker() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(
    url.includes('simple-icons') ? ['github', 'discover'] : url.includes('iconify') ? { icons: {} } : ['nextcloud'],
  )));
  const trigger = screen.getByRole('button', { name: 'Choose icon' });
  trigger.focus();
  fireEvent.click(trigger);
  return { trigger, dialog: screen.getByRole('dialog', { name: 'Choose an icon' }) };
}

describe('Correspondent settings', () => {
  it('reviews website suggestions without replacing an existing icon', async () => {
    mocks.website.mockResolvedValue({ id: 'lookup', website_url: 'https://example.com', status: 'ready', site_title: 'Example', category: 'Finance', has_icon: true, warning: null, error: null });
    const { onSaved } = renderSettings({ ...source, website_url: 'https://example.com' });
    fireEvent.click(screen.getByText('Website metadata lookup and logo search'));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Automatically look up/ }));
    await waitFor(() => expect(mocks.setWebsiteSettings).toHaveBeenCalledWith(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Use website icon' }));
    await waitFor(() => expect(mocks.applyWebsite).toHaveBeenCalledWith(7, { lookup_id: 'lookup', expected_updated_at: source.updated_at, use_icon: true, use_category: false }));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ icon: 'upload' }));
  });

  it('blocks website icon replacement when an icon is already set', async () => {
    mocks.website.mockResolvedValue({ id: 'lookup', website_url: 'https://example.com', status: 'ready', site_title: null, category: null, has_icon: true, warning: null, error: null });
    renderSettings({ ...source, website_url: 'https://example.com', icon: 'lucide:building' });
    fireEvent.click(screen.getByText('Website metadata lookup and logo search'));
    expect(await screen.findByRole('button', { name: 'Use website icon' })).toBeDisabled();
    expect(screen.getByText('Your existing icon will not be replaced.')).toBeInTheDocument();
  });
  it('previews a Logo.dev result and only saves it when selected', async () => {
    const { onSaved } = renderSettings({ ...source, website_url: 'https://example.com' });
    fireEvent.click(screen.getByText('Website metadata lookup and logo search'));
    fireEvent.click(screen.getByRole('button', { name: 'Search Logo.dev' }));
    expect(await screen.findByAltText('Logo.dev suggestion')).toBeInTheDocument();
    expect(mocks.searchLogo).toHaveBeenCalledWith(7);
    expect(mocks.upload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use Logo.dev logo' }));
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledWith(7, source.updated_at, expect.any(File)));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ icon: 'upload' }));
  });

  it('surfaces Logo.dev errors and does not replace an existing icon', async () => {
    mocks.searchLogo.mockRejectedValueOnce(new Error('Logo.dev has no logo for this website.'));
    renderSettings({ ...source, website_url: 'https://example.com', icon: 'lucide:building' });
    fireEvent.click(screen.getByText('Website metadata lookup and logo search'));
    fireEvent.click(screen.getByRole('button', { name: 'Search Logo.dev' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Logo.dev has no logo');
    fireEvent.click(screen.getByRole('button', { name: 'Search Logo.dev' }));
    expect(await screen.findByRole('button', { name: 'Use Logo.dev logo' })).toBeDisabled();
  });
  it('opens directly and saves a brand icon with the chosen color', async () => {
    const { container } = renderSettings();
    await edit();
    const { trigger, dialog } = openIconPicker();
    const picker = within(dialog);
    expect(dialog).toHaveAccessibleDescription(/do not enter private data/i);
    fireEvent.click(picker.getByRole('button', { name: 'Brands' }));
    fireEvent.change(picker.getByRole('searchbox'), { target: { value: 'github' } });
    fireEvent.click(picker.getByRole('button', { name: 'Set icon color to #3b82f6' }));
    const brand = await picker.findByRole('button', { name: 'Select si:github' });
    const brandImage = brand.querySelector('img')!;
    fireEvent.error(brandImage);
    expect(brandImage).toHaveAttribute('src', githubIconUrl);
    fireEvent.click(brand);
    expect(dialog).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(container.querySelector('.correspondent-icon-choice img')).toHaveAttribute('src', githubIconUrl);
    expect(container.querySelector('.correspondent-brand-icon')).toHaveStyle({ color: 'rgb(59, 130, 246)' });
    expect(mocks.metadata).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({ icon: 'si:github@#3b82f6' })));
  });

  it('uses the brand color in Auto and restores it after a custom color', async () => {
    const { container } = renderSettings();
    await edit();
    let { dialog } = openIconPicker();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Brands' }));
    fireEvent.change(within(dialog).getByRole('searchbox'), { target: { value: 'discover' } });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Select si:discover' }));
    expect(container.querySelector('.correspondent-icon-choice .correspondent-brand-icon')).toHaveStyle({ color: '#ff6000' });

    ({ dialog } = openIconPicker());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Set icon color to #3b82f6' }));
    expect(container.querySelector('.correspondent-icon-choice .correspondent-brand-icon')).toHaveStyle({ color: '#3b82f6' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use theme color' }));
    expect(container.querySelector('.correspondent-icon-choice .correspondent-brand-icon')).toHaveStyle({ color: '#ff6000' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({ icon: 'si:discover' })));
  });

  it('restores the saved color and can reset it without choosing a new icon', async () => {
    renderSettings({ ...source, icon: 'mdi:home@#3b82f6' });
    await edit();
    const { dialog } = openIconPicker();
    const picker = within(dialog);
    expect(picker.getByRole('button', { name: 'Set icon color to #3b82f6' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(picker.getByRole('button', { name: 'Use theme color' }));
    fireEvent.click(picker.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({ icon: 'mdi:home' })));
  });

  it('saves an uploaded icon separately while retaining other draft changes', async () => {
    const { onSaved, container } = renderSettings();
    await edit();
    typeCategory('Utilities');
    fireEvent.click(screen.getByText('Upload a custom icon'));
    expect(screen.getByRole('button', { name: 'Upload icon now' })).toBeDisabled();
    const input = screen.getByLabelText('Custom icon') as HTMLInputElement;
    const openFileDialog = vi.spyOn(input, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: 'Choose file' }));
    expect(openFileDialog).toHaveBeenCalledOnce();
    const file = new File(['image'], 'icon.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [file] } });
    expect(screen.getByText('icon.png')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload icon now' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Upload icon now' }));
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledWith(7, source.updated_at, file));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ icon: 'upload' }));
    expect(shownCategory()).toHaveTextContent('Utilities');
    expect(screen.getByRole('status')).toHaveTextContent('Other changes still need to be saved');
    expect(screen.getByText('No file selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload icon now' })).toBeDisabled();
    expect(container.querySelector('img')).toHaveAttribute('src', expect.stringContaining('/api/sources/7/custom-icon'));
  });

  it('discards the selected upload on cancel', async () => {
    renderSettings();
    await edit();
    fireEvent.click(screen.getByText('Upload a custom icon'));
    fireEvent.change(screen.getByLabelText('Custom icon'), { target: { files: [new File(['image'], 'icon.png', { type: 'image/png' })] } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit settings' }));
    fireEvent.click(screen.getByText('Upload a custom icon'));
    expect(screen.getByText('No file selected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Upload icon now' })).toBeDisabled();
  });

  it('rejects icons over 1 MB without uploading', async () => {
    renderSettings();
    await edit();
    const file = new File([new Uint8Array(1024 * 1024 + 1)], 'big.png', { type: 'image/png' });
    fireEvent.click(screen.getByText('Upload a custom icon'));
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

  it('links an existing Paperless tag selected as the category', async () => {
    renderSettings();
    await edit();
    pickTag('Med', /^Medical$/);
    expect(screen.getByText('Linked Paperless tag:')).toHaveTextContent('Linked Paperless tag: Medical');
    expect(screen.queryByRole('button', { name: 'Create in Paperless' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({
      category: 'Medical',
      category_tag_id: 2,
    })));
    expect(mocks.createTag).not.toHaveBeenCalled();
  });

  it('shows the parent on the linked category pill and finds children by parent in the picker', async () => {
    mocks.categoryTags.mockResolvedValue({
      tag_ids: [2],
      tags: [{ id: 1, name: 'Financial', color: '#336699' }, { id: 2, name: 'Credit Card', parent: 1, color: '#80cc44' }],
      available: true,
    });
    const { container } = renderSettings({ ...source, category: 'Credit Card', category_tag_id: 2 });
    await edit();
    const pill = screen.getByText('Linked Paperless tag:').querySelector('.tag-pill');
    expect(pill).toHaveClass('tag-pill--md');
    expect(pill?.querySelector('.tag-pill-parent')).toHaveTextContent('Financial');
    expect(pill?.querySelector('.tag-pill-parent')).toHaveStyle({ backgroundColor: '#336699' });
    expect(container.querySelector('datalist')).toBeNull();

    fireEvent.change(categoryInput(), { target: { value: 'Financial' } });
    const child = screen.getByRole('option', { name: /Credit Card\s*Financial/ });
    expect(screen.queryByRole('option', { name: /^Financial$/ })).not.toBeInTheDocument();
    fireEvent.click(child);
    fireEvent.change(screen.getByLabelText('Website'), { target: { value: 'https://example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({
      category: 'Credit Card', category_tag_id: 2,
    })));
  });

  it('links the selected tag by ID even when names are ambiguous', async () => {
    mocks.categoryTags.mockResolvedValue({
      tag_ids: [],
      tags: [{ id: 1, name: 'Financial' }, { id: 2, name: 'Medical', parent: 1 }, { id: 3, name: 'Medical' }],
      available: true,
    });
    renderSettings();
    await edit();
    pickTag('Financial', /Medical\s*Financial/);
    expect(shownCategory()).toHaveTextContent('Medical');
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({
      category: 'Medical', category_tag_id: 2,
    })));
  });

  it('clears the category and its linked tag together', async () => {
    renderSettings({ ...source, category: 'Medical', category_tag_id: 2 });
    await edit();
    fireEvent.focus(categoryInput());
    fireEvent.click(screen.getByRole('option', { name: 'No category' }));
    expect(screen.queryByText('Linked Paperless tag:')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({
      category: null, category_tag_id: null,
    })));
  });

  it('keeps the tag menu inside a modal dialog, where Escape closes only the menu', async () => {
    render(<MemoryRouter><dialog open><CorrespondentSettings source={source} onSaved={vi.fn()} onReload={vi.fn()} initialEditing /></dialog></MemoryRouter>);
    await screen.findByText(/Matching: Automatic/);
    fireEvent.focus(categoryInput());
    expect(screen.getByRole('option', { name: 'Medical' }).closest('dialog')).not.toBeNull();
    expect(fireEvent.keyDown(categoryInput(), { key: 'Escape' })).toBe(false);
    expect(screen.queryByRole('option', { name: 'Medical' })).not.toBeInTheDocument();
  });

  it('saves a new category locally and removes its previous tag link by default', async () => {
    renderSettings({ ...source, category: 'Medical', category_tag_id: 2 });
    await edit();
    typeCategory('Health');
    expect(screen.getByRole('button', { name: 'Create in Paperless' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({
      category: 'Health',
      category_tag_id: null,
    })));
    expect(mocks.createTag).not.toHaveBeenCalled();
  });

  it('preserves a legacy category and tag link when editing other settings', async () => {
    renderSettings({ ...source, category: 'Health', category_tag_id: 2 });
    await edit();
    expect(screen.getByText('Linked Paperless tag:')).toHaveTextContent('Linked Paperless tag: Medical');
    fireEvent.change(screen.getByLabelText('Website'), { target: { value: 'https://example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({
      category: 'Health',
      category_tag_id: 2,
    })));
  });

  it('preserves an unavailable link until the category is changed', async () => {
    mocks.categoryTags.mockResolvedValue({ tag_ids: [], tags: [], available: false });
    renderSettings({ ...source, category: 'Health', category_tag_id: 42 });
    await edit();
    expect(screen.getByText('Linked Paperless tag:', { exact: false })).toHaveTextContent('Linked Paperless tag: #42 (unavailable)');
    typeCategory('Utilities');
    expect(screen.queryByRole('button', { name: 'Create in Paperless' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({
      category: 'Utilities',
      category_tag_id: null,
    })));
  });

  it('creates a Paperless tag only after explicit action and links it in the draft', async () => {
    renderSettings();
    await edit();
    typeCategory('Utilities');
    expect(mocks.createTag).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Create in Paperless' }));
    await waitFor(() => expect(mocks.createTag).toHaveBeenCalledWith('tag', 'Utilities'));
    expect(await screen.findByRole('status')).toHaveTextContent('created in Paperless and linked in this draft');
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({
      category: 'Utilities',
      category_tag_id: 3,
    })));
  });

  it('does not silently link or create an ambiguous tag name', async () => {
    // Neither duplicate is in the curated choices, so the name can only be typed.
    mocks.categoryTags.mockResolvedValue({ tag_ids: [9], tags: [{ id: 2, name: 'Medical' }, { id: 3, name: 'medical' }], available: true });
    renderSettings();
    await edit();
    typeCategory('Medical');
    expect(screen.getByText(/Multiple Paperless tags have this name/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create in Paperless' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({ category: 'Medical', category_tag_id: null })));
    expect(mocks.createTag).not.toHaveBeenCalled();
  });

  it('keeps the category draft when Paperless tag creation fails', async () => {
    mocks.createTag.mockRejectedValue(new Error('Paperless is offline'));
    renderSettings();
    await edit();
    typeCategory('Utilities');
    fireEvent.click(screen.getByRole('button', { name: 'Create in Paperless' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not create Paperless tag: Paperless is offline');
    expect(shownCategory()).toHaveTextContent('Utilities');
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledWith(7, expect.objectContaining({ category: 'Utilities', category_tag_id: null })));
  });

  it('does not offer tag creation when Paperless writes are disabled', async () => {
    mocks.read.mockResolvedValue({ ...paperless, writes_enabled: false });
    renderSettings();
    await edit();
    typeCategory('Utilities');
    expect(screen.getByRole('button', { name: 'Create in Paperless' })).toBeDisabled();
    expect(mocks.createTag).not.toHaveBeenCalled();
  });

  it('preserves local success and requires a Paperless reload after an uncertain write', async () => {
    mocks.update.mockRejectedValue(new Error('Connection lost'));
    renderSettings();
    await edit();
    typeCategory('Utilities');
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
    typeCategory('Utilities');
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.metadata).toHaveBeenCalledOnce());
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('lets the user correct a rejected local value without discarding the draft', async () => {
    const { ApiError } = await import('../lib/api');
    mocks.metadata.mockRejectedValueOnce(new ApiError('Invalid icon', 422));
    renderSettings();
    await edit();
    typeCategory('Utilities');
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('OWL rejected these settings');
    expect(shownCategory()).toHaveTextContent('Utilities');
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
