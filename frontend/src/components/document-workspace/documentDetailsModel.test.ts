import { describe, expect, it } from 'vitest';
import { initialMetadata, namingCustomFields, sparseMetadataPatch, type IntakeCore } from './documentDetailsModel';

describe('ordinary custom field drafts', () => {
  it('uses current draft values for naming without losing stored or complex fields', () => {
    const core: IntakeCore = {
      document: { id: 1, title: 'Document', modified: 'rev', custom_fields: [
        { field: 1, value: 'old' }, { field: 2, value: false }, { field: 3, value: [7] },
      ], review_fields: [
        { field: 1, name: 'Invoice', value: 'old', data_type: 'string', editable: true, audit: false },
        { field: 2, name: 'Paid', value: false, data_type: 'boolean', editable: true, audit: false },
        { field: 3, name: 'Links', value: [7], data_type: 'documentlink', editable: true, audit: false },
      ] },
      taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [],
        custom_fields: [{ id: 3, name: 'Links', data_type: 'documentlink' }] },
      preview_url: '/preview/1', write_enabled: true,
      analysis: { status: 'fresh', available: true, reasons: [], analyzer_version: '', current_source_fingerprint: '' },
    };
    const draft = initialMetadata(core);
    expect(namingCustomFields(core, { ...draft, customFields: { ...draft.customFields, '1': 'new' } })).toEqual([
      { field: 1, value: 'new' }, { field: 2, value: false }, { field: 3, value: ['7'] },
    ]);
    expect(namingCustomFields({ ...core, document: { ...core.document, custom_fields: undefined } }, draft)).toBeNull();
  });
  it('sends typed booleans and select IDs and preserves decimal precision', () => {
    const core: IntakeCore = {
      document: {
        id: 1, title: 'Document', modified: 'rev', tags: [],
        review_fields: [
          { field: 1, name: 'Verified', value: null, data_type: 'boolean', editable: true, audit: false },
          { field: 2, name: 'Amount', value: null, data_type: 'decimal', editable: true, audit: false },
          { field: 3, name: 'Priority', value: null, data_type: 'select', editable: true, audit: false,
            options: [{ id: 7, label: 'High' }] },
        ],
      },
      taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
      preview_url: '/preview/1',
      write_enabled: true,
      analysis: {
        status: 'fresh', available: true, reasons: [], analyzer_version: '',
        current_source_fingerprint: '',
      },
    };
    const baseline = initialMetadata(core);
    const draft = { ...baseline, customFields: { '1': 'false', '2': '123456789.123456', '3': '7' } };
    expect(sparseMetadataPatch(draft, baseline, core, 'service_account').metadata.custom_fields).toEqual([
      { field: 1, value: false },
      { field: 2, value: '123456789.123456' },
      { field: 3, value: 7 },
    ]);
  });

  it('sends document links as IDs and rejects invalid or duplicate IDs', () => {
    const core: IntakeCore = {
      document: {
        id: 1, title: 'Document', modified: 'rev', tags: [],
        review_fields: [{ field: 4, name: 'Links', value: [7, 9], data_type: 'documentlink', editable: true, audit: false }],
      },
      taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
      preview_url: '/preview/1', write_enabled: true,
      analysis: { status: 'fresh', available: true, reasons: [], analyzer_version: '', current_source_fingerprint: '' },
    };
    const baseline = initialMetadata(core);
    const draft = { ...baseline, customFields: { '4': '7, 12' } };
    expect(sparseMetadataPatch(draft, baseline, core, 'service_account')).toEqual({
      metadata: { custom_fields: [{ field: 4, value: [7, 12] }] },
      base_metadata: { custom_fields: [{ field: 4, value: [7, 9] }] },
    });
    expect(() => sparseMetadataPatch({ ...draft, customFields: { '4': '7, 7' } }, baseline, core, 'service_account')).toThrow('distinct document IDs');
  });
});
