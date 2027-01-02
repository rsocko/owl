import { ChevronLeft, ChevronRight, ExternalLink, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { endpoints } from '../lib/api';
import { formatDocumentCurrency } from '../lib/currency';
import { formatDate, type SourceDocument } from '../lib/documentSources';
import { useCurrencySettings } from './CurrencySettings';
import { useDocumentRangeSelection } from '../hooks/useDocumentRangeSelection';
import DocumentViewerModal from './DocumentViewerModal';
import DocumentPreviewPane from './document-workspace/DocumentPreviewPane';
import QuickTriageDialog from './document-workspace/QuickTriageDialog';
import './source-document-evidence.css';
import { TagList } from './tags/TagPill';

export function SourceDocumentAmount({ document }: { document: SourceDocument }) {
  const { defaultCurrency } = useCurrencySettings();
  if (document.document_amount == null) return null;
  const amount = formatDocumentCurrency(document.document_amount, document.document_currency, defaultCurrency);
  return <span>Document amount: {amount ?? `${document.document_amount} (currency unavailable)`}</span>;
}

export function SourceDocumentList({
  documents, selected, onToggle, onSelect, onPreview, getStatus, disabled, renderTags, selectOnRowClick = false,
}: {
  documents: SourceDocument[];
  selected?: number[];
  onToggle?: (id: number) => void;
  onSelect?: (id: number, checked: boolean, event: { shiftKey: boolean }) => void;
  onPreview: (document: SourceDocument) => void;
  getStatus?: (document: SourceDocument) => string | undefined;
  disabled?: boolean;
  renderTags?: (document: SourceDocument) => ReactNode;
  selectOnRowClick?: boolean;
}) {
  const selectRange = useDocumentRangeSelection<number>();
  const select = (id: number, checked: boolean, event: { shiftKey: boolean }) => {
    if (onSelect) {
      onSelect(id, checked, event);
      return;
    }
    const current = new Set(selected ?? []);
    const next = selectRange(id, checked, event, documents.map((document) => document.id), current);
    for (const value of documents) {
      if (current.has(value.id) !== next.has(value.id)) onToggle?.(value.id);
    }
  };
  return (
    <div className="source-document-list">
      {documents.map((document) => (
        <div className={`source-document-row${selectOnRowClick && (onToggle || onSelect) ? ' source-document-row-selectable' : ''}${selectOnRowClick && selected?.includes(document.id) ? ' source-document-row-selected' : ''}`} key={document.id}
          onClick={selectOnRowClick && (onToggle || onSelect) ? (event) => {
            const target = event.target;
            if (!(target instanceof Element) || target.closest('button, a, input, select, textarea, label, [role="button"], [contenteditable="true"], [tabindex]')) return;
            const checkbox = event.currentTarget.querySelector('input[type="checkbox"]');
            if (!checkbox || checkbox.matches(':disabled')) return;
            select(document.id, !selected?.includes(document.id), event);
          } : undefined}>
          {(onToggle || onSelect) && selectOnRowClick ? <label className="source-document-select">
            <input type="checkbox" aria-label={`Select ${document.title}`}
              disabled={disabled}
              checked={selected?.includes(document.id) ?? false}
              onChange={(event) => select(document.id, event.target.checked, event.nativeEvent as MouseEvent)} />
          </label> : onToggle || onSelect ? <input type="checkbox" aria-label={`Select ${document.title}`}
            disabled={disabled}
            checked={selected?.includes(document.id) ?? false}
            onChange={(event) => select(document.id, event.target.checked, event.nativeEvent as MouseEvent)} /> : null}
          <button type="button" className="source-document-thumb" aria-label={`View ${document.title}`}
            onClick={(event) => {
              if (!disabled && (onToggle || onSelect) && (event.shiftKey || event.ctrlKey || event.metaKey)) {
                select(document.id, !selected?.includes(document.id), event);
              } else onPreview(document);
            }}>
            <img src={endpoints.statements.documentThumb(String(document.id))} alt="" loading="lazy" />
          </button>
          <div className="source-document-copy">
            <strong>{document.title}</strong>
            <small>{formatDate(document.created)} · {document.document_type ?? 'Unknown document type'}</small>
            {document.document_amount != null ? <small><SourceDocumentAmount document={document} /></small> : null}
            {renderTags ? renderTags(document) : <TagList tags={document.tags} focusable />}
            <small>{document.account_identifier_display && document.account_identifier_source !== 'extraction_failed'
              ? `Account ${document.account_identifier_display} · ${document.account_identifier_source === 'extracted' ? 'from existing OCR' : document.account_identifier_source === 'stored' ? 'stored metadata' : 'source unspecified'}`
              : 'Account unresolved'} · Paperless #{document.id}</small>
            {getStatus?.(document) ? <small>{getStatus(document)}</small> : null}
          </div>
          <button type="button" className="source-document-open" onClick={() => onPreview(document)}
            aria-label={`View document: ${document.title}`}>View</button>
        </div>
      ))}
    </div>
  );
}

export function SourceDocumentInspector({
  document, documents, onChange, onClose,
}: {
  document: SourceDocument;
  documents: SourceDocument[];
  onChange: (document: SourceDocument) => void;
  onClose: () => void;
}) {
  const [sideBySide, setSideBySide] = useState(false);
  const triggerRef = useRef<Element | null>(window.document.activeElement);
  useEffect(() => {
    return () => {
      if (triggerRef.current instanceof HTMLElement && triggerRef.current.isConnected) triggerRef.current.focus();
    };
  }, []);
  const index = documents.findIndex((item) => item.id === document.id);
  const navigation = <nav className="doc-viewer-navigation" aria-label="Preview navigation">
    <button type="button" disabled={index <= 0} onClick={() => onChange(documents[index - 1])}><ChevronLeft /> Previous</button>
    <span>{index + 1} of {documents.length}</span>
    <button type="button" disabled={index < 0 || index >= documents.length - 1} onClick={() => onChange(documents[index + 1])}>Next <ChevronRight /></button>
  </nav>;
  if (!sideBySide) {
    return <DocumentViewerModal documentId={document.id} title={document.title} onClose={onClose}
      showMonarchDelivery={false} preserveContext navigation={navigation} onSideBySide={() => setSideBySide(true)} />;
  }
  return <SourceDocumentSideBySide document={document} documents={documents} onChange={onChange}
    onClose={onClose} onPopup={() => setSideBySide(false)} />;
}

function SourceDocumentSideBySide({
  document, documents, onChange, onClose, onPopup,
}: {
  document: SourceDocument;
  documents: SourceDocument[];
  onChange: (document: SourceDocument) => void;
  onClose: () => void;
  onPopup: () => void;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  const [quickOpen, setQuickOpen] = useState(false);
  const quickOpenRef = useRef(quickOpen);
  onCloseRef.current = onClose;
  quickOpenRef.current = quickOpen;
  useEffect(() => {
    const trigger = window.document.activeElement;
    closeRef.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !quickOpenRef.current) onCloseRef.current();
    };
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('keydown', keydown);
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  const index = documents.findIndex((item) => item.id === document.id);
  const preview = endpoints.statements.documentPreview(String(document.id));
  return (
    <aside className="source-document-inspector" aria-label="Document preview">
      <header>
        <div><h2>{document.title}</h2><p>{formatDate(document.created)} · {document.document_type ?? 'Unknown document type'}</p></div>
        <button ref={closeRef} type="button" aria-label="Close document preview" onClick={onClose}><X /></button>
      </header>
      <nav aria-label="Preview navigation">
        <button type="button" disabled={index <= 0} onClick={() => onChange(documents[index - 1])}><ChevronLeft /> Previous</button>
        <span>{index + 1} of {documents.length}</span>
        <button type="button" disabled={index < 0 || index >= documents.length - 1} onClick={() => onChange(documents[index + 1])}>Next <ChevronRight /></button>
        <button type="button" onClick={() => setQuickOpen(true)}>Quick triage</button>
        <button type="button" onClick={onPopup}>Open centered preview</button>
        <a href={preview} target="_blank" rel="noreferrer"><ExternalLink /> New tab</a>
      </nav>
      <div className="source-document-preview">
        <DocumentPreviewPane key={document.id} title={document.title} previewUrl={preview} />
      </div>
      {quickOpen ? <QuickTriageDialog documentId={document.id} onClose={() => setQuickOpen(false)} /> : null}
    </aside>
  );
}
