import { createContext, useContext, useMemo } from 'react';
import { indexTags, type PaperlessTag, type TagIndex } from '../../lib/tags';

export const TagCatalogContext = createContext<PaperlessTag[]>([]);

/** The shared Paperless tag catalog, overlaid with any tags the caller already loaded. */
export function useTagIndex(local?: PaperlessTag[]): TagIndex {
  const shared = useContext(TagCatalogContext);
  return useMemo(() => indexTags(shared, local), [shared, local]);
}
