import { useEffect, useState } from 'react';
import { endpoints } from '../../lib/api';
import { formatDocumentCurrency } from '../../lib/currency';
import type { DocumentAction } from '../../lib/documentActions';
import { useCurrencySettings } from '../CurrencySettings';
import { DocumentWorkspaceTabs } from '../DocumentWorkspace';
import DocumentNotesHistory from '../DocumentNotesHistory';
import DocumentMetadataTab from './tabs/DocumentMetadataTab';
import type { IntakeCore } from './documentDetailsModel';
import '../../styles/document-workspace.css';
import '../../styles/document-workspace-inbox.css';

type Tab = 'details' | 'actions' | 'related' | 'notes' | 'history' | 'ocr';
type Relationship = {
  id: string;
  source_document_id: number;
  target_document_id: number;
  relationship_type: string;
  provenance: string;
  related_document?: { id: number; title: string } | null;
};
type Data = {
  details: IntakeCore;
  actions: { actions: DocumentAction[] };
  related: { relationships: Relationship[] };
  ocr: { text?: string | null };
};
type DataTab = keyof Data;

const tabs = [
  { key: 'details', label: 'Details' },
  { key: 'actions', label: 'Actions' },
  { key: 'related', label: 'Related' },
  { key: 'notes', label: 'Notes' },
  { key: 'history', label: 'History' },
  { key: 'ocr', label: 'OCR' },
];

function PreviewTabData({ documentId, tab, onPreview }: {
  documentId: number;
  tab: DataTab;
  onPreview: (document: { id: number; title: string }) => void;
}) {
  const [data, setData] = useState<Data[DataTab] | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const { defaultCurrency } = useCurrencySettings();

  useEffect(() => {
    let active = true;
    setData(null);
    setError('');
    const request = tab === 'details' ? endpoints.intake.documentCore(documentId)
      : tab === 'actions' ? endpoints.intake.documentActions(documentId)
        : tab === 'related' ? endpoints.intake.documentRelationships(documentId)
          : endpoints.intake.documentOcr(documentId);
    void request.then((result) => {
      if (active) setData(result as Data[DataTab]);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'The request failed.');
    });
    return () => { active = false; };
  }, [documentId, tab, attempt]);

  if (error) return <div role="alert"><p>Could not load {tab}: {error}</p><button className="btn" type="button" onClick={() => setAttempt((value) => value + 1)}>Retry</button></div>;
  if (!data) return <p role="status">Loading {tab}…</p>;

  if (tab === 'details') {
    const core = data as Data['details'];
    return <DocumentMetadataTab document={{
      document_id: documentId,
      title: core.document.title,
      correspondent: core.taxonomies.correspondents.find((item) => item.id === core.document.correspondent)?.name,
      document_type: core.taxonomies.document_types.find((item) => item.id === core.document.document_type)?.name,
      document_date: core.document.created,
    }} />;
  }
  if (tab === 'actions') {
    const { actions } = data as Data['actions'];
    return <section><h3>Actions</h3>{actions.length ? <ul className="doc-viewer-detail-list">
      {actions.map((action) => {
        const amount = formatDocumentCurrency(action.amount, null, defaultCurrency)
          ?? (action.amount == null ? null : `${action.amount} (currency unavailable)`);
        return <li key={action.id}>
          <strong>{action.title || action.action_type || `Action #${action.id}`}</strong>
          <span>{[action.action_type, action.status, action.due_date ? `Due ${action.due_date}` : null, amount].filter(Boolean).join(' · ')}</span>
          {action.summary ? <p>{action.summary}</p> : null}
        </li>;
      })}
    </ul> : <p>No actions recorded.</p>}</section>;
  }
  if (tab === 'related') {
    const { relationships } = data as Data['related'];
    return <section><h3>Related documents</h3>{relationships.length ? <ul className="doc-viewer-detail-list">
      {relationships.map((relationship) => {
        const id = relationship.source_document_id === documentId ? relationship.target_document_id : relationship.source_document_id;
        const title = relationship.related_document?.title || `Document #${id}`;
        return <li key={relationship.id}>
          <button type="button" className="doc-viewer-related-link" onClick={() => onPreview({ id, title })}>{title}</button>
          <span>{relationship.relationship_type.replaceAll('_', ' ')} · {relationship.provenance}</span>
        </li>;
      })}
    </ul> : <p>No linked documents.</p>}</section>;
  }
  const text = (data as Data['ocr']).text;
  return <section><h3>Searchable OCR text</h3>{text ? <p className="doc-viewer-ocr-text">{text}</p> : <p>No OCR text available.</p>}</section>;
}

export default function DocumentPreviewDetails({ documentId, initialTab = 'details', onPreview }: {
  documentId: number;
  initialTab?: 'details' | 'related';
  onPreview: (document: { id: number; title: string }) => void;
}) {
  const [tab, setTab] = useState<Tab>(initialTab);
  return <DocumentWorkspaceTabs tabs={tabs} active={tab} onChange={(value) => setTab(value as Tab)}
    ariaLabel="Preview document sections" className="doc-viewer-tabs" contentClassName="doc-viewer-tab-content">
    {tab === 'notes' || tab === 'history'
      ? <DocumentNotesHistory key={`${documentId}-${tab}`} documentId={documentId} mode={tab} readOnly />
      : <PreviewTabData key={`${documentId}-${tab}`} documentId={documentId} tab={tab} onPreview={onPreview} />}
  </DocumentWorkspaceTabs>;
}
