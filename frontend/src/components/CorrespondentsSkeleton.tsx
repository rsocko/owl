type Props = {
  label: string;
  variant?: 'directory' | 'list' | 'detail';
};

export function CorrespondentsSkeleton({ label, variant = 'list' }: Props) {
  return <div className={`correspondents-skeleton correspondents-skeleton-${variant}`} role="status" aria-label={label}>
    <div aria-hidden="true">
      {variant !== 'detail' ? <div className="correspondents-skeleton-toolbar">
        <div className="skeleton-line" />
        <div className="skeleton-line" />
        {variant === 'directory' ? <div className="skeleton-line" /> : null}
      </div> : <div className="correspondents-skeleton-detail-heading">
        <div className="skeleton-line skeleton-line-lg" />
        <div className="skeleton-line" />
      </div>}
      <div className="correspondents-skeleton-rows">
        {Array.from({ length: variant === 'detail' ? 3 : 5 }, (_, index) => <div className="correspondents-skeleton-row" key={index}>
          <div className="correspondents-skeleton-identity">
            <div className="skeleton-line correspondents-skeleton-icon" />
            <div className="correspondents-skeleton-copy">
              <div className="skeleton-line" />
              <div className="skeleton-line skeleton-line-sm" />
            </div>
          </div>
          {variant === 'directory' ? <>
            <div className="skeleton-line correspondents-skeleton-secondary" />
            <div className="skeleton-line correspondents-skeleton-secondary" />
          </> : null}
        </div>)}
      </div>
    </div>
  </div>;
}
