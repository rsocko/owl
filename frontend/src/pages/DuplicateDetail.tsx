import { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Button, Card, SkeletonLoader } from '../components/ui';
import { endpoints, type LinkType } from '../lib/api';
import type { DocumentSummaryModel } from '../lib/api';
import DocumentSummary from '../components/DocumentSummary';
import DocumentComparisonDialog from '../components/document-workspace/DocumentComparisonDialog';
import { LINK_LABELS } from '../components/document-workspace/relationshipSuggestion';
import '../styles/duplicate-detail.css';

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

interface DocMetadata {
  document_id?: number;
  title?: string;
  provider?: string;
  provider_name?: string;
  amount?: number | string;
  date_of_service?: string;
  invoice_number?: string;
  claim_number?: string;
}

interface DuplicatePairDetail {
  id: string;
  doc_a_id: number;
  doc_b_id: number;
  similarity_score: number;
  breakdown: Record<string, number> | null;
  status: string;
  primary_doc_id: number | null;
  resolved_at: string | null;
  created_at: string | null;
  doc_a_metadata: DocMetadata | null;
  doc_b_metadata: DocMetadata | null;
  doc_a_summary: DocumentSummaryModel;
  doc_b_summary: DocumentSummaryModel;
  relationship_proposal?: {
    source_document_id: number;
    target_document_id: number;
    relationship_type: string;
    confidence: number;
    reason_codes: string[];
    priority_adjustment: number;
    priority_explanation: string;
    auto_create: boolean;
  } | null;
}

interface DuplicateDetailProps {
  pairId: string;
  onResolved?: () => void;
  onReviewLater?: () => void;
  onDismiss?: () => void;
}

const COMPARISON_FIELDS = [
  { key: 'title', label: 'Title' },
  { key: 'provider', label: 'Provider', altKey: 'provider_name' },
  { key: 'amount', label: 'Amount' },
  { key: 'date_of_service', label: 'Date of Service' },
  { key: 'invoice_number', label: 'Invoice / Claim #', altKey: 'claim_number' },
];

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function scoreTone(score: number): 'high' | 'medium' | 'low' {
  if (score >= 0.85) return 'high';
  if (score >= 0.70) return 'medium';
  return 'low';
}

function formatFieldValue(val: unknown): string {
  if (val === null || val === undefined || val === '') return '—';
  if (typeof val === 'number') return val.toLocaleString();
  return String(val);
}

function fieldsMatch(a: unknown, b: unknown): boolean | null {
  if (a === null || a === undefined || a === '' || b === null || b === undefined || b === '') return null;
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

// ------------------------------------------------------------------
// Component
// ------------------------------------------------------------------

export default function DuplicateDetail({ pairId, onResolved, onReviewLater, onDismiss }: DuplicateDetailProps) {
  const [pair, setPair] = useState<DuplicatePairDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);
  const [linkedAs, setLinkedAs] = useState<LinkType | null>(null);
  // The queue reloads only once the comparison closes, so it can't unmount under the user.
  const changed = useRef(false);

  const loadPair = useCallback(async () => {
    setLoading(true);
    setError(null);
    setLinkedAs(null);
    try {
      const data = await endpoints.duplicates.get(pairId) as DuplicatePairDetail;
      setPair(data);
      if (data.status === 'not_duplicate') {
        // The link lookup is supplementary; the resolved status still shows without it.
        const link = await endpoints.duplicates.link(data.doc_a_id, data.doc_b_id).catch(() => null);
        if (link && link.link_type !== 'none') setLinkedAs(link.link_type);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load duplicate pair.');
    } finally {
      setLoading(false);
    }
  }, [pairId]);

  useEffect(() => {
    void loadPair();
    setComparing(false);
    changed.current = false;
  }, [loadPair]);

  const closeComparison = () => {
    setComparing(false);
    if (!changed.current) return;
    changed.current = false;
    void loadPair();
    onResolved?.();
  };

  // Loading state
  if (loading) return <SkeletonLoader variant="cards" rows={6} />;
  if (error) return <div className="text-muted">Error: {error}</div>;
  if (!pair) return <div className="text-muted">Duplicate pair not found.</div>;

  const metaA = (pair.doc_a_metadata || {}) as Record<string, unknown>;
  const metaB = (pair.doc_b_metadata || {}) as Record<string, unknown>;
  const scorePct = Math.round(pair.similarity_score * 100);
  const tone = scoreTone(pair.similarity_score);
  const isResolved = pair.status !== 'pending';

  return (
    <div className="duplicate-detail">
      {/* Overall similarity score */}
      <div className="duplicate-score-banner">
        <div className={`score-value ${tone}`}>{scorePct}%</div>
        <div>
          <div style={{ fontWeight: 600 }}>Similarity Score</div>
          <div className="score-label">
            {scorePct >= 85
              ? 'High likelihood of duplicate'
              : scorePct >= 70
                ? 'Moderate similarity — review carefully'
                : 'Low similarity — likely not duplicates'}
          </div>
        </div>
        <Badge tone={isResolved ? 'muted' : 'warning'}>
          {isResolved ? pair.status.replace('_', ' ') : 'Pending review'}
        </Badge>
      </div>

      {/* Side-by-side comparison */}
      <Card title="Document Comparison">
        <div className="duplicate-comparison">
          {([
            ['Document A', pair.doc_a_id, pair.doc_a_summary, metaA, metaB],
            ['Document B', pair.doc_b_id, pair.doc_b_summary, metaB, metaA],
          ] as const).map(([label, docId, summary, meta, other]) => {
            const isPrimary = isResolved && pair.primary_doc_id === docId;
            return (
              <div key={docId} className={`duplicate-doc-card${isPrimary ? ' primary' : ''}`}>
                <div className="duplicate-doc-card-header">
                  <div className="doc-label">
                    📄 {label} <Badge tone="muted">#{docId}</Badge>
                  </div>
                  {isPrimary && <Badge tone="info">Primary</Badge>}
                </div>
                <div className="duplicate-doc-card-body">
                  <DocumentSummary summary={summary} density="review" />
                  {COMPARISON_FIELDS.map(({ key, label: fieldLabel, altKey }) => {
                    const val = meta[key] ?? (altKey ? meta[altKey] : undefined);
                    const match = fieldsMatch(val, other[key] ?? (altKey ? other[altKey] : undefined));
                    return (
                      <div key={key} className="duplicate-field-row">
                        <span className="duplicate-field-label">{fieldLabel}</span>
                        <span className={`duplicate-field-value${match === true ? ' match' : match === false ? ' mismatch' : ''}`}>
                          {formatFieldValue(val)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
          <div className="duplicate-compare">
            <Button variant="primary" onClick={() => setComparing(true)}>
              Compare
            </Button>
          </div>
        </div>
      </Card>

      {pair.relationship_proposal && !isResolved && (
        <Card title="Related-document proposal">
          <div className="duplicate-resolution-hint">
            OWL proposes <strong>{pair.relationship_proposal.relationship_type}</strong> at{' '}
            <strong>{Math.round(pair.relationship_proposal.confidence * 100)}% confidence</strong>.
            <br />
            {pair.relationship_proposal.priority_explanation}.
            <br />
            Evidence: {pair.relationship_proposal.reason_codes.map((code) => code.replace(/_/g, ' ')).join(', ')}.
          </div>
        </Card>
      )}

      {/* Resolved state */}
      {isResolved && (
        <Card title="Resolution">
          <div style={{ textAlign: 'center', padding: '1rem', color: 'var(--text-muted)' }}>
            {linkedAs ? (
              <>✓ Linked as <strong>{LINK_LABELS[linkedAs]}</strong></>
            ) : (
              <>✓ Resolved as <strong>{pair.status.replace(/_/g, ' ')}</strong></>
            )}
            {pair.primary_doc_id && <> — Primary: Doc #{pair.primary_doc_id}</>}
          </div>
        </Card>
      )}

      {comparing && (
        <DocumentComparisonDialog
          documentId={pair.doc_a_id}
          otherId={pair.doc_b_id}
          currentLabel="Document A"
          otherLabel="Document B"
          review={{
            score: pair.similarity_score,
            onReviewLater: !isResolved && onReviewLater ? () => { setComparing(false); onReviewLater(); } : undefined,
            onDismiss: !isResolved && onDismiss ? () => { setComparing(false); onDismiss(); } : undefined,
          }}
          onLinkChanged={() => { changed.current = true; }}
          onDeleted={() => { changed.current = true; }}
          onClose={closeComparison}
        />
      )}
    </div>
  );
}
