import '../styles/loading-skeleton.css';

type Variant = 'rows' | 'detail' | 'form' | 'cards' | 'documents' | 'preview';

export default function LoadingSkeleton({ label, variant = 'rows', rows = 4 }: {
  label: string;
  variant?: Variant;
  rows?: number;
}) {
  return <div className={`loading-skeleton loading-skeleton-${variant}`} role="status" aria-label={label}>
    <span className="loading-skeleton-label">{label}</span>
    <div aria-hidden="true">
      {variant === 'detail' || variant === 'form' ? <div className="loading-skeleton-heading">
        <div className="skeleton-line skeleton-line-lg" />
        <div className="skeleton-line" />
      </div> : null}
      {variant === 'preview' ? <div className="loading-skeleton-paper">
        <div className="skeleton-line skeleton-line-lg" />
        {Array.from({ length: 8 }, (_, index) => <div className="skeleton-line" key={index} />)}
      </div> : <div className="loading-skeleton-items">
        {Array.from({ length: rows }, (_, index) => <div className="loading-skeleton-item" key={index}>
          {variant === 'documents' || variant === 'cards' ? <div className="skeleton-line loading-skeleton-thumbnail" /> : null}
          <div className="loading-skeleton-copy">
            <div className="skeleton-line" />
            <div className="skeleton-line skeleton-line-sm" />
            {variant === 'form' ? <div className="skeleton-line loading-skeleton-input" /> : null}
          </div>
        </div>)}
      </div>}
    </div>
  </div>;
}
