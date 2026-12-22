import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import DocumentWorkspaceDocumentView from '../components/document-workspace/DocumentWorkspaceDocumentView';
import DocumentDetailsEditor from '../components/document-workspace/DocumentDetailsEditor';
import type { IntakeCore } from '../components/document-workspace/documentDetailsModel';
import useUnsavedWorkspaceWarning from '../components/document-workspace/useUnsavedWorkspaceWarning';
import DocumentActionsTab from '../components/document-workspace/tabs/DocumentActionsTab';
import DocumentOcrTab from '../components/document-workspace/tabs/DocumentOcrTab';
import DocumentRelatedTab from '../components/document-workspace/tabs/DocumentRelatedTab';
import DocumentRelationshipsPanel from '../components/DocumentRelationshipsPanel';
import DocumentNotesHistory from '../components/DocumentNotesHistory';
import { ErrorState, SkeletonLoader } from '../components/ui';
import { useOcrSummary } from '../hooks/useOcrSummary';
import { endpoints } from '../lib/api';
import { documentActionMutation, type DocumentAction, type DocumentActionDraft, type DocumentActionStatus } from '../lib/documentActions';
import '../styles/document-browser.css';
import '../styles/document-workspace.css';
import '../styles/document-workspace-inbox.css';

type Tab = 'details' | 'actions' | 'related' | 'notes' | 'history' | 'ocr';
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'The request failed.';

export default function BrowseDocumentDetail() {
  const { documentId } = useParams();
  const id = Number(documentId);
  if (!Number.isSafeInteger(id) || id < 1) return <ErrorState message="Invalid document ID." />;
  return <BrowseDocument key={id} documentId={id} />;
}

export function BrowseDocument({ documentId, embedded = false, onDirtyChange }: {
  documentId: number;
  embedded?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const location = useLocation();
  const [core, setCore] = useState<IntakeCore | null>(null);
  const [actions, setActions] = useState<DocumentAction[]>([]);
  const [selectedAction, setSelectedAction] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>('details');
  const [detailsDirty, setDetailsDirty] = useState(false);
  const [actionDirty, setActionDirty] = useState(false);
  const [noteDirty, setNoteDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [actionsLoading, setActionsLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const ocr = useOcrSummary(documentId);
  useUnsavedWorkspaceWarning(detailsDirty || actionDirty || noteDirty || busy);
  useEffect(() => {
    onDirtyChange?.(detailsDirty || actionDirty || noteDirty || busy);
  }, [detailsDirty, actionDirty, noteDirty, busy, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const loadCore = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await endpoints.intake.documentCore(documentId) as IntakeCore;
      if (response.document.id !== documentId) throw new Error('Unexpected document returned.');
      setCore(response);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setLoading(false);
    }
  }, [documentId]);

  const loadActions = useCallback(async () => {
    setActionsLoading(true);
    setActionError('');
    try {
      const response = await endpoints.intake.documentActions(documentId) as { actions: DocumentAction[] };
      setActions(response.actions);
      setSelectedAction((current) => response.actions.some((action) => action.id === current) ? current : response.actions[0]?.id ?? null);
    } catch (reason) {
      setActionError(errorMessage(reason));
    } finally {
      setActionsLoading(false);
    }
  }, [documentId]);

  useEffect(() => { void loadCore(); void loadActions(); }, [loadCore, loadActions]);

  const runAction = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setActionError('');
    try {
      await operation();
      await loadActions();
    } finally {
      setBusy(false);
    }
  };
  const changeStatus = async (action: DocumentAction, status: DocumentActionStatus, snoozedUntil?: string) => {
    try {
      await runAction(() => endpoints.actionQueue.updateAction(String(action.id), {
        version: action.version, status, ...(snoozedUntil ? { snoozed_until: snoozedUntil } : {}),
      }));
    } catch (reason) {
      setActionError(errorMessage(reason));
    }
  };

  if (loading && !core) return <SkeletonLoader variant="detail-panel" />;
  if (!core || error) return <ErrorState message={`Document unavailable: ${error}`} onRetry={() => void loadCore()} />;
  const correspondent = core.taxonomies.correspondents.find((item) => item.id === core.document.correspondent);
  const documentType = core.taxonomies.document_types.find((item) => item.id === core.document.document_type);
  return <div className={`browse-document-detail${embedded ? ' browse-document-detail--embedded' : ''}`}>
    {!embedded ? <Link className="browser-back" to={`/document-views${location.search}`}>Back to documents</Link> : null}
    {message ? <p role="status">{message}</p> : null}
    <DocumentWorkspaceDocumentView
      document={{
        id: documentId,
        title: core.document.title,
        date: core.document.created || 'Not set',
        correspondent: correspondent ? <Link to={`/sources/${correspondent.id}`}>{correspondent.name}</Link> : 'Not set',
        documentType: documentType?.name || 'Not set',
      }}
      activeTab={tab}
      onTabChange={(value) => {
        if ((detailsDirty || actionDirty || noteDirty || busy) && value !== tab) {
          setMessage('Save or discard your changes before switching tabs.');
          return;
        }
        setMessage('');
        setTab(value as Tab);
      }}
      previewUrl={`${core.preview_url || endpoints.documents.previewUrl(documentId)}#page=1&zoom=page-fit`}
      headerActions={core.paperless_url ? <a className="btn" href={core.paperless_url} target="_blank" rel="noreferrer">Open in Paperless</a> : undefined}
      tabs={[{ key: 'details', label: 'Details' }, { key: 'actions', label: 'Actions' }, { key: 'related', label: 'Related' }, { key: 'notes', label: 'Notes' }, { key: 'history', label: 'History' }, { key: 'ocr', label: 'OCR' }]}
    >
      {tab === 'details' ? <DocumentDetailsEditor documentId={documentId} onDirtyChange={setDetailsDirty} onSaved={() => void loadCore()} /> : null}
      {tab === 'actions' ? <DocumentActionsTab
        documentId={documentId} actions={actions} selectedActionId={selectedAction} onSelectAction={setSelectedAction}
        onDirtyChange={setActionDirty} loading={actionsLoading} error={actionError} busy={busy}
        onOpenNotes={() => {
          if (actionDirty || busy) { setMessage('Save or discard your changes before switching tabs.'); return; }
          setMessage('');
          setTab('notes');
        }}
        onRefresh={loadActions}
        onSave={(action: DocumentAction, draft: DocumentActionDraft) => runAction(() => endpoints.actionQueue.updateAction(String(action.id), {
          version: action.version, ...documentActionMutation(draft, action),
        }))}
        onCreate={(draft: DocumentActionDraft) => runAction(() => endpoints.intake.createAction(documentId, documentActionMutation(draft)))}
        onStatus={changeStatus}
      /> : null}
      {tab === 'related' ? <DocumentRelatedTab><DocumentRelationshipsPanel document={{
        id: documentId, title: core.document.title, created: core.document.created,
        correspondent: correspondent?.name, document_type_name: documentType?.name,
      }} onToast={(text) => setMessage(text)} /></DocumentRelatedTab> : null}
      {tab === 'notes' ? <DocumentNotesHistory documentId={documentId} mode="notes" onDirtyChange={setNoteDirty} /> : null}
      {tab === 'history' ? <DocumentNotesHistory documentId={documentId} mode="history" /> : null}
      {tab === 'ocr' ? <DocumentOcrTab documentId={documentId} state={ocr} inspectHref={`/ocr-quality/documents/${documentId}`} /> : null}
    </DocumentWorkspaceDocumentView>
  </div>;
}
