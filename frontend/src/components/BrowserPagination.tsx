import './browser-pagination.css';

export default function BrowserPagination({ pageNumber, totalPages, onChange, label, numbered = false, top = false, nextPage }: {
  pageNumber: number; totalPages: number; onChange: (value: number) => void; label: string;
  numbered?: boolean; top?: boolean; nextPage?: number | null;
}) {
  const start = Math.max(1, Math.min(pageNumber - 2, totalPages - 4));
  const pages = Array.from({ length: Math.max(0, Math.min(totalPages, 5)) }, (_, index) => start + index);
  return <nav className="browser-pagination" aria-label={label}>
    <button type="button" className="btn" aria-label={top ? 'Previous page, top' : undefined}
      disabled={pageNumber <= 1} onClick={() => onChange(pageNumber - 1)}>Previous</button>
    {numbered ? pages.map((number) => <button type="button" className="btn" key={number}
      aria-label={top ? `Page ${number}, top` : undefined} aria-current={pageNumber === number ? 'page' : undefined}
      disabled={pageNumber === number} onClick={() => onChange(number)}>{number}</button>)
      : <span>{totalPages ? `Page ${pageNumber.toLocaleString('en-US')} of ${totalPages.toLocaleString('en-US')}` : 'No pages'}</span>}
    <button type="button" className="btn" aria-label={top ? 'Next page, top' : undefined}
      disabled={nextPage === null || nextPage === undefined && pageNumber >= totalPages}
      onClick={() => onChange(nextPage ?? pageNumber + 1)}>Next</button>
  </nav>;
}
