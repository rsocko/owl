import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, ListChecks, TriangleAlert } from 'lucide-react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import DocumentWorkspaceDocumentView from '../components/document-workspace/DocumentWorkspaceDocumentView';
import SharedQuickTriage from '../components/document-workspace/SharedQuickTriage';
import { ocrTab } from '../components/document-workspace/OcrTabLabel';
import DocumentDetailsEditor from '../components/document-workspace/DocumentDetailsEditor';
import type { IntakeCore } from '../components/document-workspace/documentDetailsModel';
import useUnsavedWorkspaceWarning from '../components/document-workspace/useUnsavedWorkspaceWarning';
import DocumentActionsTab from '../components/document-workspace/tabs/DocumentActionsTab';
import DocumentOcrTab from '../components/document-workspace/tabs/DocumentOcrTab';
import DocumentRelatedTab from '../components/document-workspace/tabs/DocumentRelatedTab';
import DocumentInvestigationTab from '../components/document-workspace/tabs/DocumentInvestigationTab';
import DocumentRelationshipsPanel from '../components/DocumentRelationshipsPanel';
import { WorkspaceNavigationContext } from '../components/document-workspace/WorkspaceNavigationGuard';
import DocumentNotesHistory from '../components/DocumentNotesHistory';
import { ErrorState, SkeletonLoader } from '../components/ui';
import { useOcrSummary } from '../hooks/useOcrSummary';
import { endpoints } from '../lib/api';
import { documentActionMutation, type DocumentAction, type DocumentActionDraft, type DocumentActionStatus } from '../lib/documentActions';
import '../styles/document-browser.css';
import '../styles/document-workspace.css';
import '../styles/document-workspace-inbox.css';

type Tab = 'quick' | 'details' | 'actions' | 'related' | 'investigation' | 'notes' | 'history' | 'ocr';
type Navigation = { previous: boolean; next: boolean; onPrevious: () => void; onNext: () => void };
type BrowsePage = {
  results: Array<{ id: number }>;
  next_page: number | null;
};
type NavigationError = { kind: 'missing' | 'empty-page' } | { kind: 'failed'; message: string; direction?: -1 | 1 };
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'The request failed.';

export default function BrowseDocumentDetail() {
  const { documentId } = useParams();
  const id = Number(documentId);
  if (!Number.isSafeInteger(id) || id < 1) return <ErrorState message="Invalid document ID." />;
  return <BrowseDocument key={id} documentId={id} />;
}

export function BrowseDocument({ documentId, embedded = false, onDirtyChange, navigation, onDeleted, initialTab, parentGuardsNavigation = false }: {
  documentId: number;
  embedded?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  navigation?: Navigation;
  onDeleted?: () => void;
  initialTab?: 'quick';
  parentGuardsNavigation?: boolean;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const workspaceNavigation = useContext(WorkspaceNavigationContext);
  const [core, setCore] = useState<IntakeCore | null>(null);
  const [actions, setActions] = useState<DocumentAction[]>([]);
  const [selectedAction, setSelectedAction] = useState<number | null>(null);
  const [paymentFocus, setPaymentFocus] = useState<{ actionId: number | null; revision: number } | null>(
    () => new URLSearchParams(location.search).get('reviewPayment') === '1' ? { actionId: null, revision: 1 } : null,
  );
  const [tab, setTab] = useState<Tab>(() => {
    const params = new URLSearchParams(location.search);
    return initialTab === 'quick' ? 'quick' : params.get('reviewPayment') === '1' ? 'actions'
      : params.get('tab') === 'related' ? 'related'
        : params.get('tab') === 'investigation' ? 'investigation' : 'details';
  });
  const [detailsDirty, setDetailsDirty] = useState(false);
  const [actionDirty, setActionDirty] = useState(false);
  const [noteDirty, setNoteDirty] = useState(false);
  const [quickDirty, setQuickDirty] = useState(false);
  const previousTab = useRef<Tab>('details');
  const [loading, setLoading] = useState(true);
  const [actionsLoading, setActionsLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [browsePage, setBrowsePage] = useState<BrowsePage | null>(null);
  const [navigationError, setNavigationError] = useState<NavigationError | null>(null);
  const [navigationBusy, setNavigationBusy] = useState(false);
  const [navigationRevision, setNavigationRevision] = useState(0);
  const [advanceAfterSave, setAdvanceAfterSave] = useState(false);
  const active = useRef(true);
  const dirtyRef = useRef(false);
  const dirty = detailsDirty || actionDirty || noteDirty || quickDirty || busy;
  dirtyRef.current = dirty;
  const search = location.search;
  const browseParams = new URLSearchParams(search);
  const hasBrowseContext = browseParams.get('browse_context') === '1'
    || ['saved_view', 'search', 'correspondent', 'series', 'document_type', 'tag', 'ordering', 'page', 'page_size']
      .some((key) => browseParams.has(key));
  browseParams.delete('browse_context');
  const browseQuery = browseParams.toString();
  const browseHref = `/document-views${browseQuery ? `?${browseQuery}` : ''}`;
  const pageNumber = Number(browseParams.get('page') || 1);
  const index = browsePage?.results.findIndex((item) => item.id === documentId) ?? -1;
  const ocr = useOcrSummary(documentId);
  useUnsavedWorkspaceWarning(dirty, !parentGuardsNavigation);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  useEffect(() => {
    if (embedded || !hasBrowseContext) return;
    let current = true;
    setBrowsePage(null);
    setNavigationError(null);
    endpoints.documentViews.browseDocuments(browseQuery)
      .then((response) => {
        if (!current) return;
        const result = response as BrowsePage;
        setBrowsePage(result);
        if (hasBrowseContext && !result.results.some((item) => item.id === documentId)) {
          setNavigationError({ kind: 'missing' });
        }
      })
      .catch((reason: unknown) => {
        if (current) setNavigationError({ kind: 'failed', message: errorMessage(reason) });
      });
    return () => { current = false; };
  }, [documentId, embedded, browseQuery, hasBrowseContext, navigationRevision]);
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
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

  const changeTab = useCallback((value: string) => {
    if ((detailsDirty || actionDirty || noteDirty || quickDirty || busy) && value !== tab) {
      setMessage('Save or discard your changes before switching tabs.');
      return;
    }
    setMessage('');
    if (value !== 'quick') previousTab.current = value as Tab;
    setTab(value as Tab);
  }, [detailsDirty, actionDirty, noteDirty, quickDirty, busy, tab]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey
        || !(target instanceof HTMLElement) || target.isContentEditable
        || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
        || document.querySelector('[role="dialog"][aria-modal="true"]')
        || event.key.toLowerCase() !== 'q') return;
      event.preventDefault();
      changeTab(tab === 'quick' ? previousTab.current : 'quick');
    };
    document.addEventListener('keydown', handleShortcut);
    return () => document.removeEventListener('keydown', handleShortcut);
  }, [changeTab, tab]);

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
  const moveDocument = async (direction: -1 | 1) => {
    if (dirtyRef.current || navigationBusy || !browsePage || index < 0) return;
    const adjacent = browsePage.results[index + direction];
    if (adjacent) {
      const destination = `/document-views/${adjacent.id}${search}`;
      workspaceNavigation?.approveNavigation(destination);
      void navigate(destination);
      return;
    }
    const targetPage = direction === -1 ? pageNumber - 1 : browsePage.next_page;
    if (!targetPage || targetPage < 1) return;
    const params = new URLSearchParams(search);
    params.set('page', String(targetPage));
    setNavigationBusy(true);
    setNavigationError(null);
    try {
      const requestParams = new URLSearchParams(params);
      requestParams.delete('browse_context');
      const result = await endpoints.documentViews.browseDocuments(requestParams.toString()) as BrowsePage;
      const target = direction === -1 ? result.results.at(-1) : result.results[0];
      if (!target) {
        if (active.current) setNavigationError({ kind: 'empty-page' });
        return;
      }
      if (active.current && !dirtyRef.current) {
        const destination = `/document-views/${target.id}?${params.toString()}`;
        workspaceNavigation?.approveNavigation(destination);
        void navigate(destination);
      }
    } catch (reason) {
      if (active.current) setNavigationError({ kind: 'failed', message: errorMessage(reason), direction });
    } finally {
      if (active.current) setNavigationBusy(false);
    }
  };
  const browseControls = {
    previous: index >= 0 && (index > 0 || pageNumber > 1),
    next: index >= 0 && (index < (browsePage?.results.length ?? 0) - 1 || Boolean(browsePage?.next_page)),
    onPrevious: () => void moveDocument(-1),
    onNext: () => void moveDocument(1),
  };
  const availableControls = embedded ? navigation : hasBrowseContext ? browseControls : undefined;
  const controls = availableControls && (availableControls.previous || availableControls.next) ? availableControls : undefined;
  const nextControl = useRef(controls);
  nextControl.current = controls;
  useEffect(() => {
    if (!advanceAfterSave || dirty) return;
    const timer = window.setTimeout(() => {
      if (!dirtyRef.current && nextControl.current?.next) nextControl.current.onNext();
      setAdvanceAfterSave(false);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [advanceAfterSave, dirty]);

  if (loading && !core) return <SkeletonLoader variant="detail-panel" />;
  if (!core || error) return <ErrorState message={`Document unavailable: ${error}`} onRetry={() => void loadCore()} />;
  const correspondent = core.taxonomies.correspondents.find((item) => item.id === core.document.correspondent);
  const documentType = core.taxonomies.document_types.find((item) => item.id === core.document.document_type);
  return <div className={`browse-document-detail${embedded ? ' browse-document-detail--embedded' : ''}`}>
    {dirty && controls ? <p role="status">Save or discard your changes before moving to another document.</p> : null}
    {message ? <p role="status">{message}</p> : null}
    <DocumentWorkspaceDocumentView
      document={{
        id: documentId,
        title: core.document.title,
        context: <>{!embedded ? <Link className="browser-back" to={browseHref}>Back to documents</Link> : null}<span>Document #{documentId}</span></>,
        date: core.document.created || 'Not set',
        correspondent: correspondent ? <Link to={`/correspondents-home/${correspondent.id}`}>{correspondent.name}</Link> : 'Not set',
        documentType: documentType?.name || 'Not set',
      }}
      activeTab={tab}
      showCounts
      deleteBlocked={dirty}
      onDeleted={embedded ? onDeleted : () => { void navigate(browseHref, { replace: true }); }}
      seriesRevision={core.document.modified}
      countActions={actionsLoading || actionError ? undefined : actions}
      onReviewPayment={(actionId) => {
        if (dirty) {
          setMessage('Save or discard your changes before reviewing payment.');
          return;
        }
        if (actionId !== null) setSelectedAction(actionId);
        setPaymentFocus((current) => ({ actionId, revision: (current?.revision ?? 0) + 1 }));
        setMessage('');
        setTab('actions');
      }}
      onTabChange={changeTab}
      previewUrl={`${core.preview_url || endpoints.documents.previewUrl(documentId)}#page=1&view=FitH`}
      headerActions={<>
        <button type="button" className="btn" onClick={() => changeTab(tab === 'quick' ? previousTab.current : 'quick')}>
          <ListChecks size={16} /> Quick triage <kbd>Q</kbd>
        </button>
        {controls || navigationError ? <div className="browser-detail-navigation">
          {controls ? <nav aria-label="Document navigation" className="browser-detail-navigation-controls">
            <button type="button" className="btn browser-detail-navigation-button" aria-label="Previous document" title="Previous document" disabled={dirty || navigationBusy || !controls.previous} onClick={controls.onPrevious}><ChevronLeft size={18} aria-hidden="true" /></button>
            <button type="button" className="btn browser-detail-navigation-button" aria-label="Next document" title="Next document" disabled={dirty || navigationBusy || !controls.next} onClick={controls.onNext}><ChevronRight size={18} aria-hidden="true" /></button>
          </nav> : null}
          {navigationError ? <div role={navigationError.kind === 'failed' ? 'alert' : 'status'} className={`browser-detail-navigation-${navigationError.kind === 'failed' ? 'warning' : 'notice'}`}>
            {navigationError.kind === 'failed' ? <TriangleAlert size={16} aria-hidden="true" /> : null}
            <div>
              {navigationError.kind !== 'failed' ? <>
                {navigationError.kind === 'missing' ? 'This document is no longer on this results page.' : 'The adjacent results page is empty.'}{' '}
                <Link to={browseHref}>Back to documents</Link>
              </> : <>
                {hasBrowseContext ? 'Navigation unavailable' : 'Document fields unavailable'}: {navigationError.message}{' '}
                <button type="button" onClick={() => {
                  if (navigationError.direction) void moveDocument(navigationError.direction);
                  else setNavigationRevision((value) => value + 1);
                }}>{hasBrowseContext ? 'Retry navigation' : 'Retry'}</button>
              </>}
            </div>
          </div> : null}
        </div> : null}
        {core.paperless_url ? <a className="btn" href={core.paperless_url} target="_blank" rel="noreferrer">Open in Paperless</a> : null}
      </>}
      tabs={[{ key: 'quick', label: 'Quick triage' }, { key: 'details', label: 'Details' }, { key: 'actions', label: 'Actions' }, { key: 'related', label: 'Related' }, { key: 'investigation', label: 'Investigate' }, { key: 'notes', label: 'Notes' }, { key: 'history', label: 'History' }, ocrTab(ocr.assessment)]}
    >
      {tab === 'quick' ? <SharedQuickTriage key={documentId} core={core} actions={actions}
        actionsLoading={actionsLoading || Boolean(actionError)} actionReviewDirty={actionDirty}
        onRelated={() => changeTab('related')} onChanged={loadCore} onDirtyChange={setQuickDirty}
        onToast={setMessage}
        actionReview={<DocumentActionsTab
          documentId={documentId} actions={actions} selectedActionId={selectedAction}
          onSelectAction={(id) => { setPaymentFocus(null); setSelectedAction(id); }}
          onDirtyChange={setActionDirty} loading={actionsLoading} error={actionError} busy={busy}
          hideDocumentPayment onOpenNotes={() => changeTab('notes')} onRefresh={loadActions}
          onSave={(action: DocumentAction, draft: DocumentActionDraft) => runAction(() => endpoints.actionQueue.updateAction(String(action.id), {
            version: action.version, ...documentActionMutation(draft, action),
          }))}
          onCreate={(draft: DocumentActionDraft) => runAction(() => endpoints.intake.createAction(documentId, documentActionMutation(draft)))}
          onStatus={changeStatus}
        />} /> : null}
      {tab === 'details' ? <>
        <DocumentDetailsEditor documentId={documentId} onDirtyChange={setDetailsDirty}
          onSaved={() => void loadCore()} onSaveAndNext={controls ? () => setAdvanceAfterSave(true) : undefined}
          canSaveAndNext={Boolean(controls?.next) && !navigationBusy} />
      </> : null}
      {tab === 'actions' ? <DocumentActionsTab
        documentId={documentId} actions={actions} selectedActionId={selectedAction}
        onSelectAction={(id) => { setPaymentFocus(null); setSelectedAction(id); }} paymentFocus={paymentFocus}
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
      <div hidden={tab !== 'investigation'}>
        <DocumentInvestigationTab documentId={documentId} onOpenActions={() => changeTab('actions')} />
      </div>
    </DocumentWorkspaceDocumentView>
  </div>;
}
