import { fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';
import { endpoints } from '../lib/api';
import Settings from './Settings';
import { CurrencySettingsProvider } from '../components/CurrencySettings';

function render(ui: ReactElement, path = '/settings#currency') {
  return rtlRender(<MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>);
}

const {
  getTyrionMock,
  testTyrionMock,
  syncTyrionMock,
  updateSettingsMock,
  updateTyrionMock,
} = vi.hoisted(() => ({
  getTyrionMock: vi.fn(),
  testTyrionMock: vi.fn(),
  syncTyrionMock: vi.fn(),
  updateSettingsMock: vi.fn(),
  updateTyrionMock: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  api: {
    get: vi.fn().mockImplementation((path: string) => {
      if (path === '/api/title-rules') return Promise.resolve([]);
      if (path === '/api/title-rules/metadata') {
        return Promise.resolve({ correspondents: [], document_types: [], tags: [] });
      }
      return Promise.resolve({});
    }),
  },
  endpoints: {
    settings: {
      get: vi.fn().mockResolvedValue({ write_to_paperless: true, investigations_enabled: false }),
      update: vi.fn(),
    },
    currencySettings: {
      get: vi.fn().mockResolvedValue({ default_currency: 'USD' }),
      update: vi.fn(),
    },
    documentSources: {
      matchOptions: vi.fn().mockResolvedValue({
        payees: [], categories: [{ id: 'cat-1', name: 'Gas & Electric', group: 'Bills' }], categories_error: null,
        tags: [{ id: 4, name: 'Utilities' }], document_types: [], paperless_error: null, mappings: [],
      }),
      replaceCategoryMappings: vi.fn().mockImplementation(async (mappings) => ({ mappings })),
    },
    sourceCategoryTags: {
      get: vi.fn().mockResolvedValue({ tag_ids: [], tags: [], available: true }),
      update: vi.fn(),
    },
    admin: {
      schedules: {
        get: vi.fn().mockResolvedValue({}),
        update: vi.fn(),
      },
      retention: {
        get: vi.fn().mockResolvedValue({}),
        update: vi.fn(),
      },
      storage: vi.fn().mockResolvedValue({}),
      cleanup: vi.fn(),
      documentTypes: vi.fn().mockResolvedValue({ types: [], has_saved_mapping: false }),
      documentTypeMapping: { update: vi.fn() },
    },
    llm: {
      models: vi.fn().mockResolvedValue({ available_models: [] }),
      test: vi.fn(),
    },
    paperlessHealth: vi.fn().mockResolvedValue({ status: 'ok' }),
    documentViews: {
      groups: vi.fn().mockResolvedValue({ groups: [] }),
      browseCatalog: vi.fn().mockResolvedValue({
        views: [{ id: 7, name: 'Bills' }],
        document_types: [{ id: 11, name: 'Invoice' }],
      }),
      saveGroups: vi.fn(),
      customFields: vi.fn().mockResolvedValue({
        custom_fields: [{ id: 3, name: 'Invoice number', data_type: 'string' }],
      }),
      fieldSettings: vi.fn().mockResolvedValue({ document_types: [], saved_views: [] }),
      saveFieldSettings: vi.fn().mockImplementation(async (body) => body),
    },
    statements: {
      externalCandidateConnection: getTyrionMock,
      updateExternalCandidateConnection: updateTyrionMock,
      testExternalCandidateConnection: testTyrionMock,
      syncExternalCandidates: syncTyrionMock,
      deleteExternalCandidateConnection: vi.fn(),
    },
    actionQueue: {
      settings: vi.fn().mockResolvedValue({
        scan_mode: 'tags',
        monitor_tags: ['Inbox'],
        saved_view_id: null,
        lookback_days: 548,
        confidence_threshold: 70,
        document_limit: null,
        rate_limit_delay: 0.25,
        remove_source_tag_on_resolve: true,
      }),
      updateSettings: updateSettingsMock,
      metadataTags: vi.fn().mockResolvedValue({
        tags: [
          { id: 1, name: 'Inbox' },
          { id: 2, name: 'Finance' },
        ],
      }),
      metadataSavedViews: vi.fn().mockResolvedValue({ saved_views: [] }),
      checkMetadataSchema: vi.fn().mockResolvedValue({
        status: 'ready', can_setup: false, ready_count: 16, total_count: 16, fields: [],
      }),
      setupMetadataSchema: vi.fn(),
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  getTyrionMock.mockResolvedValue({
    configured: false,
    token_configured: false,
    verify_ssl: true,
    timeout_seconds: 30,
  });
  testTyrionMock.mockResolvedValue({
    status: 'connected',
    message: 'OWL successfully connected to Tyrion.',
    checked_at: '2026-10-18T12:00:00Z',
    monarch_status: 'authenticated',
    monarch_message: 'The bridge reports an authenticated session. This does not test a live Monarch transaction query.',
    monarch_mode: 'live',
  });
  syncTyrionMock.mockResolvedValue({ idempotent: false });
  updateSettingsMock.mockResolvedValue({ status: 'ok' });
  updateTyrionMock.mockResolvedValue({
    configured: true,
    base_url: 'https://tyrion.test',
    token_configured: true,
    verify_ssl: true,
    timeout_seconds: 30,
  });
});

describe('Action Queue settings', () => {
  it('saves the persistent document investigation setting', async () => {
    render(<Settings />, '/settings#document-investigations');
    const checkbox = await screen.findByRole('checkbox', { name: 'Allow document investigations' });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'Save investigation setting' }));

    await waitFor(() => expect(endpoints.settings.update).toHaveBeenCalledWith({
      investigations_enabled: true,
    }));
    expect(await screen.findByText('Document investigation setting saved.')).toBeInTheDocument();
  });

  it('saves an explicit saved-view field override', async () => {
    render(<Settings />, '/settings#document-fields');
    fireEvent.change(await screen.findByLabelText('Configure'), { target: { value: 'saved_views' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Saved view' }), { target: { value: '7' } });
    fireEvent.click(screen.getByLabelText('Invoice number · string'));
    fireEvent.click(screen.getByRole('button', { name: 'Save browse fields' }));

    expect(await screen.findByText('Browse fields saved.')).toBeInTheDocument();
    expect(endpoints.documentViews.saveFieldSettings).toHaveBeenCalledWith({
      document_types: [],
      saved_views: [{ subject_id: 7, field_ids: [3] }],
      detail_default: [],
      detail_default_configured: false,
      detail_document_types: [],
    });
  });

  it('saves an ordered, type-specific detail group', async () => {
    render(<Settings />, '/settings#document-fields');
    fireEvent.click(await screen.findByRole('tab', { name: 'Detail layout' }));
    fireEvent.change(screen.getByLabelText('Detail document type'), { target: { value: '11' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add detail group' }));
    fireEvent.change(screen.getByLabelText('Group name for New group'), { target: { value: 'Account' } });
    fireEvent.change(screen.getByLabelText('Add field to Account'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save detail layout' }));

    expect(await screen.findByText('Document-type detail layout saved.')).toBeInTheDocument();
    expect(endpoints.documentViews.saveFieldSettings).toHaveBeenCalledWith(expect.objectContaining({
      detail_default: [],
      detail_default_configured: false,
      detail_document_types: [{
        subject_id: 11,
        groups: [expect.objectContaining({
          name: 'Account',
          field_ids: [3],
          visible: true,
        })],
      }],
    }));
  });

  it('finds settings by their controls and links to the matching section', async () => {
    render(<Settings />);
    await screen.findByLabelText('Default currency');
    const nav = screen.getByRole('navigation', { name: 'Settings sections' });
    const search = screen.getByRole('searchbox', { name: 'Search settings' });

    fireEvent.change(search, { target: { value: 'payment checks' } });
    expect(within(nav).getByRole('link', { name: 'Schedules' })).toHaveAttribute('href', '/settings#schedules');
    expect(within(nav).queryByRole('link', { name: 'Currency' })).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: 'unfindable setting' } });
    expect(within(nav).getByRole('status')).toHaveTextContent('No settings found');
    fireEvent.change(search, { target: { value: '' } });
    expect(within(nav).getByRole('link', { name: 'View groups' })).toHaveAttribute('href', '/settings#view-groups');
  });

  it('keeps unsaved settings when navigating between sections', async () => {
    render(<CurrencySettingsProvider><Settings /></CurrencySettingsProvider>);
    const currency = await screen.findByLabelText('Default currency');
    await waitFor(() => expect(currency).toHaveValue('USD'));
    fireEvent.change(currency, { target: { value: 'EUR' } });
    fireEvent.click(screen.getByRole('link', { name: /^Tyrion$/ }));
    expect(document.getElementById('currency')).not.toBeVisible();
    expect(await screen.findByLabelText('Tyrion base URL')).toBeInTheDocument();
    expect(currency).toHaveValue('EUR');
    expect(screen.getByRole('link', { name: /^Tyrion$/ })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByRole('link', { name: 'Currency' }));
    expect(screen.getByLabelText('Default currency')).toHaveValue('EUR');
  });

  it('recognizes existing settings deep links', async () => {
    rtlRender(<MemoryRouter initialEntries={['/settings#view-groups']}><Settings /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'View groups' })).toHaveAttribute('aria-current', 'page');
    expect(document.getElementById('currency')).not.toBeVisible();
  });

  it('opens metadata setup from its deep link and provisions missing fields', async () => {
    vi.mocked(endpoints.actionQueue.checkMetadataSchema).mockResolvedValueOnce({
      status: 'missing', can_setup: true, ready_count: 15, total_count: 16,
      fields: [{ key: 'patient', name: 'Patient Name', type: 'string', options: [], status: 'missing' }],
    });
    vi.mocked(endpoints.actionQueue.setupMetadataSchema).mockResolvedValueOnce({
      status: 'ready', can_setup: false, ready_count: 16, total_count: 16, fields: [],
    });
    render(<Settings />, '/settings#paperless-schema');

    expect(await screen.findByRole('link', { name: 'Metadata schema' })).toHaveAttribute('aria-current', 'location');
    expect(screen.getByLabelText('Paperless URL')).toBeVisible();
    fireEvent.click(await screen.findByRole('button', { name: 'Set up complete metadata schema' }));
    expect(await screen.findByText('Complete Paperless metadata schema is ready.')).toBeVisible();
    expect(endpoints.actionQueue.setupMetadataSchema).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Set up complete metadata schema' })).not.toBeInTheDocument();
  });

  it('reports a metadata check failure without offering stale setup', async () => {
    vi.mocked(endpoints.actionQueue.checkMetadataSchema)
      .mockResolvedValueOnce({ status: 'missing', can_setup: true, ready_count: 0, total_count: 1, fields: [] })
      .mockRejectedValueOnce(new Error('Paperless is unavailable'));
    render(<Settings />, '/settings#paperless');

    expect(await screen.findByRole('button', { name: 'Set up complete metadata schema' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Check metadata schema' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Paperless is unavailable');
    expect(screen.queryByRole('button', { name: 'Set up complete metadata schema' })).not.toBeInTheDocument();
  });

  it('saves the default currency and loads it again', async () => {
    vi.mocked(endpoints.currencySettings.get).mockResolvedValue({ default_currency: 'USD' });
    vi.mocked(endpoints.currencySettings.update).mockResolvedValue({ default_currency: 'EUR' });
    const { unmount } = render(<CurrencySettingsProvider><Settings /></CurrencySettingsProvider>);
    const input = await screen.findByLabelText('Default currency');
    await waitFor(() => expect(input).toHaveValue('USD'));
    fireEvent.change(input, { target: { value: 'eur' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save currency' }));
    await waitFor(() => expect(endpoints.currencySettings.update).toHaveBeenCalledWith('EUR'));
    await screen.findByText('Default currency saved.');
    unmount();

    vi.mocked(endpoints.currencySettings.get).mockResolvedValue({ default_currency: 'EUR' });
    render(<CurrencySettingsProvider><Settings /></CurrencySettingsProvider>);
    await waitFor(() => expect(screen.getByLabelText('Default currency')).toHaveValue('EUR'));
  });

  it('can disable scheduled relationship prefetch', async () => {
    render(<Settings />, '/settings#schedules');
    const heading = await screen.findByText('Related-document suggestions');
    const card = heading.parentElement?.parentElement;
    expect(card).not.toBeNull();
    fireEvent.click(within(card!).getByRole('checkbox', { name: 'Enable Related-document suggestions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save schedules' }));
    await waitFor(() => expect(endpoints.admin.schedules.update).toHaveBeenCalledWith(
      expect.objectContaining({
        relationship_suggestion_prefetch: expect.objectContaining({ enabled: false, limit: 4 }),
      }),
    ));
  });

  it('lets the user enable and save background payment checks', async () => {
    render(<Settings />, '/settings#schedules');
    const checkbox = await screen.findByRole('checkbox', { name: /enable background payment checks/i });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: /save schedules/i }));
    await waitFor(() => {
      expect(endpoints.admin.schedules.update).toHaveBeenCalledWith(
        expect.objectContaining({
          payment_evidence_refresh: { enabled: true, cron: '*/30 * * * *', limit: 5 },
        }),
      );
    });
  });

  it('saves the source-tag removal preference', async () => {
    render(<Settings />, '/settings#action-source');

    const checkbox = await screen.findByRole('checkbox', {
      name: /remove intake tags when resolved/i,
    });

    expect((checkbox as HTMLInputElement).checked).toBe(true);

    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: /save source settings/i }));

    await waitFor(() => {
      expect(updateSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          monitor_tags: ['Inbox'],
          remove_source_tag_on_resolve: false,
        }),
      );
    });
  });

  it('saves the action and payment lookback', async () => {
    render(<Settings />, '/settings#action-source');

    const lookback = await screen.findByLabelText('Action/payment lookback');
    fireEvent.change(lookback, { target: { value: '365' } });
    fireEvent.click(screen.getByRole('button', { name: /save source settings/i }));

    await waitFor(() => {
      expect(updateSettingsMock).toHaveBeenCalledWith(
        expect.objectContaining({ lookback_days: 365 }),
      );
    });
  });

  describe('Tyrion settings', () => {
    it('saves a tag to Monarch category mapping', async () => {
      render(<Settings />, '/settings#tyrion');

      fireEvent.click(await screen.findByRole('button', { name: 'Add mapping' }));
      const save = screen.getByRole('button', { name: 'Save category mappings' });
      expect(save).toBeDisabled();
      fireEvent.change(screen.getByLabelText('Mapping 1 tag or document type'), { target: { value: 'tag:4' } });
      fireEvent.change(screen.getByLabelText('Mapping 1 Monarch category'), { target: { value: 'cat-1' } });
      fireEvent.click(save);

      expect(await screen.findByText('Category mappings saved.')).toBeInTheDocument();
      expect(endpoints.documentSources.replaceCategoryMappings).toHaveBeenCalledWith([
        { source_kind: 'tag', source_id: 4, category_id: 'cat-1', category_name: 'Gas & Electric' },
      ]);
    });

    it('links to the entered Tyrion URL only when it is a valid web URL', async () => {
      getTyrionMock.mockResolvedValueOnce({
        configured: true,
        source: 'saved',
        base_url: 'https://tyrion.test',
        token_configured: true,
        verify_ssl: true,
        timeout_seconds: 30,
      });
      render(<Settings />, '/settings#tyrion');

      const link = await screen.findByRole('link', { name: 'Open Tyrion (new tab)' });
      expect(link).toHaveAttribute('href', 'https://tyrion.test/');
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');

      const url = screen.getByLabelText('Tyrion base URL');
      fireEvent.change(url, { target: { value: 'http://localhost:3000/tyrion' } });
      expect(link).toHaveAttribute('href', 'http://localhost:3000/tyrion');
      fireEvent.change(url, { target: { value: 'javascript:alert(1)' } });
      expect(screen.queryByRole('link', { name: 'Open Tyrion (new tab)' })).not.toBeInTheDocument();
      fireEvent.change(url, { target: { value: '' } });
      expect(screen.queryByRole('link', { name: 'Open Tyrion (new tab)' })).not.toBeInTheDocument();
    });

    it('shows saved configuration as unverified until a test succeeds', async () => {
      getTyrionMock.mockResolvedValueOnce({
        configured: true,
        source: 'saved',
        base_url: 'https://tyrion.test',
        token_configured: true,
        verify_ssl: true,
        timeout_seconds: 30,
      });
      render(<Settings />, '/settings#tyrion');

      expect(await screen.findAllByText('Saved · not tested this session')).toHaveLength(3);
      expect(screen.getAllByText('Connected')).toHaveLength(1);

      fireEvent.click(screen.getAllByRole('button', { name: /test connection/i })[0]);

      await waitFor(() => expect(screen.getAllByText('Connected')).toHaveLength(4));
      expect(screen.getAllByText('OWL successfully connected to Tyrion.')).toHaveLength(2);
      expect(screen.getByText('Authenticated')).toBeInTheDocument();
      expect(screen.getByText(/does not test a live Monarch transaction query/i)).toBeInTheDocument();
      expect(screen.getByText(/Last test started/)).toBeInTheDocument();
      expect(testTyrionMock).toHaveBeenCalledWith();
    });

    it('shows an expired Monarch session separately from Tyrion connectivity', async () => {
      getTyrionMock.mockResolvedValueOnce({
        configured: true,
        source: 'saved',
        base_url: 'https://tyrion.test',
        token_configured: true,
        verify_ssl: true,
        timeout_seconds: 30,
      });
      testTyrionMock.mockResolvedValueOnce({
        status: 'connected',
        message: 'OWL successfully connected to Tyrion.',
        checked_at: '2026-10-18T12:00:00Z',
        monarch_status: 'expired',
        monarch_message: 'The Monarch session has expired. Sign in again in Tyrion.',
        monarch_mode: 'demo',
      });
      render(<Settings />, '/settings#tyrion');
      await screen.findAllByText('Saved · not tested this session');
      fireEvent.click(screen.getAllByRole('button', { name: /test connection/i })[0]);
      expect(await screen.findByText(/Session expired/)).toBeInTheDocument();
      expect(screen.getByText(/Sign in again in Tyrion/)).toBeInTheDocument();
      expect(screen.getByText(/demo mode/)).toBeInTheDocument();
      expect(screen.getAllByText('Connected')).toHaveLength(4);
    });

    it('shows the previous test time without presenting its result as current', async () => {
      getTyrionMock.mockResolvedValue({
        configured: true,
        source: 'saved',
        base_url: 'https://tyrion.test',
        token_configured: true,
        verify_ssl: true,
        timeout_seconds: 30,
        last_tested_at: '2026-10-18T12:00:00Z',
        last_test_status: 'connected',
        last_source_as_of: '2026-08-24T12:00:00Z',
      });
      render(<Settings />, '/settings#tyrion');
      expect(await screen.findByText(/Last test started.*OWL reached Tyrion.*previous result/)).toBeInTheDocument();
      expect(screen.getAllByText('Saved · not tested this session')).toHaveLength(3);
      expect(screen.getByText(/Document signals snapshot from/)).toHaveTextContent(
        'Testing the connection does not refresh these signals.',
      );
      fireEvent.click(screen.getAllByRole('button', { name: 'Refresh' })[0]);
      expect(await screen.findByText(/Last test started.*OWL reached Tyrion.*previous result/)).toBeInTheDocument();
      expect(getTyrionMock).toHaveBeenCalledTimes(2);
    });

    it('syncs document signals and reports an unchanged snapshot', async () => {
      getTyrionMock.mockResolvedValue({
        configured: true,
        source: 'saved',
        base_url: 'https://tyrion.test',
        token_configured: true,
        verify_ssl: true,
        timeout_seconds: 30,
      });
      syncTyrionMock.mockResolvedValueOnce({ idempotent: true });
      render(<Settings />, '/settings#tyrion');
      fireEvent.click(await screen.findByRole('button', { name: 'Sync document signals' }));
      expect(await screen.findByText('Tyrion returned no newer document signals.')).toBeInTheDocument();
      expect(syncTyrionMock).toHaveBeenCalledOnce();
      expect(getTyrionMock).toHaveBeenCalledTimes(2);
    });

    it('saves a user-managed Tyrion connection and verifies it server-side', async () => {
      render(<Settings />, '/settings#tyrion');

      fireEvent.change(await screen.findByLabelText('Tyrion base URL'), {
        target: { value: 'https://tyrion.test' },
      });
      fireEvent.change(screen.getByLabelText('API token'), {
        target: { value: 'secret-token' },
      });
      fireEvent.click(screen.getByRole('button', { name: /save tyrion configuration/i }));

      await waitFor(() => {
        expect(endpoints.statements.updateExternalCandidateConnection).toHaveBeenCalledWith({
          base_url: 'https://tyrion.test',
          api_token: 'secret-token',
          verify_ssl: true,
          timeout_seconds: 30,
        });
        expect(testTyrionMock).toHaveBeenCalledWith();
      });
      await waitFor(() => expect(screen.getAllByText('Connected')).toHaveLength(4));
      expect(screen.getByText('Tyrion configuration saved and connection verified.')).toBeInTheDocument();
      expect((screen.getByLabelText('API token') as HTMLInputElement).value).toBe('');
    });

    it('keeps a saved configuration distinct when automatic verification fails', async () => {
      testTyrionMock.mockRejectedValueOnce(
        new Error("Tyrion's candidate endpoint was not found. Check the Tyrion base URL and version."),
      );
      render(<Settings />, '/settings#tyrion');

      fireEvent.change(await screen.findByLabelText('Tyrion base URL'), {
        target: { value: 'https://tyrion.test' },
      });
      fireEvent.click(screen.getByRole('button', { name: /save tyrion configuration/i }));

      expect(await screen.findAllByText('Connection failed')).toHaveLength(3);
      expect(screen.getByText(/configuration was saved, but the connection test failed/i)).toBeInTheDocument();
      expect(screen.getAllByText('Connected')).toHaveLength(1);
    });
  });

  it('searches, adds, and removes source tags by name', async () => {
    render(<Settings />, '/settings#action-source');

    const typeahead = await screen.findByRole('combobox', { name: 'Monitor tags' });
    fireEvent.change(typeahead, { target: { value: 'fin' } });
    fireEvent.click(screen.getByRole('option', { name: 'Finance' }));
    expect(screen.getByText('Finance')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Remove Finance' }));
    expect(screen.queryByRole('button', { name: 'Remove Finance' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Inbox' })).toBeDisabled();
  });
});
