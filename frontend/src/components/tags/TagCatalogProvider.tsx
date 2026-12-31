import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../../lib/api';
import type { PaperlessTag } from '../../lib/tags';
import { TagCatalogContext } from './tagCatalog';

const REFRESH_AFTER_MS = 60_000;

export default function TagCatalogProvider({ children }: { children: ReactNode }) {
  const [tags, setTags] = useState<PaperlessTag[]>([]);
  useEffect(() => {
    let active = true;
    let loadedAt = 0;
    const load = async () => {
      if (Date.now() - loadedAt < REFRESH_AFTER_MS) return;
      loadedAt = Date.now();
      try {
        const next = await api.get<PaperlessTag[]>('/api/paperless/tags');
        if (active && Array.isArray(next)) setTags(next);
      } catch {
        // Tags still render by name when Paperless is unavailable; retry on the next focus.
        loadedAt = 0;
      }
    };
    const refresh = () => void load();
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, []);
  return <TagCatalogContext.Provider value={tags}>{children}</TagCatalogContext.Provider>;
}
