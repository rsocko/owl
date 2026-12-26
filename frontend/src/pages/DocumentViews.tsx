import { parseApiDate } from '../lib/dateTime';
import { useCallback, useEffect, useState } from 'react';
import { Button, ErrorState, PageHeader, SkeletonLoader } from '../components/ui';
import { endpoints } from '../lib/api';
import DocumentBrowser, { type SavedViewNavigationMetadata } from '../components/DocumentBrowser';

type ViewProvider = 'paperless' | 'owl';
type ViewLaunch = 'paperless' | 'owl';
type ViewAvailability = 'ready' | 'unavailable' | 'unsupported';

interface DocumentView {
  id: string;
  label: string;
  description: string | null;
  provider: ViewProvider;
  source_id: number | string;
  launch: ViewLaunch;
  href: string | null;
  count: number | null;
  availability: ViewAvailability;
  checked_at: string;
  error: { code: string; message: string } | null;
}

interface DocumentViewGroup {
  id: string;
  label: string;
  description: string | null;
  default_expanded: boolean;
  views: DocumentView[];
}

interface DocumentViewCatalog {
  configured: boolean;
  generated_at: string;
  groups: DocumentViewGroup[];
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Document views could not be loaded.';
}

function checkedTime(value: string): string {
  const checked = parseApiDate(value);
  if (Number.isNaN(checked.getTime())) return 'Freshness unavailable';
  return checked.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export default function DocumentViews() {
  const [catalog, setCatalog] = useState<DocumentViewCatalog | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadCatalog = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const response = (await endpoints.documentViews.list()) as DocumentViewCatalog;
      setCatalog(response);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadCatalog();
  }, [loadCatalog]);

  return (
    <>
      <PageHeader
        title="Documents & Views"
        desc="Find documents and explore saved Paperless views."
        actions={
          <Button onClick={() => void loadCatalog(true)} disabled={loading || refreshing}>
            {refreshing ? 'Refreshing…' : 'Refresh counts'}
          </Button>
        }
      />

      <DocumentBrowser viewMetadata={Object.fromEntries(
        (catalog?.groups.flatMap((group) => group.views) ?? [])
          .filter((view) => view.provider === 'paperless')
          .map((view) => [Number(view.source_id), {
            count: view.count,
            availability: view.availability,
            checked_at: checkedTime(view.checked_at),
            paperlessHref: view.launch === 'paperless' ? view.href : null,
          } satisfies SavedViewNavigationMetadata]),
      )} />
      {loading ? <SkeletonLoader variant="cards" /> : null}
      {!loading && error ? <ErrorState message={error} onRetry={() => void loadCatalog()} /> : null}
    </>
  );
}
