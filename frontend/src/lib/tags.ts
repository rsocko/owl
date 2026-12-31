/** Paperless tag helpers. Hierarchy comes only from Paperless `parent` IDs, never from tag names. */
export interface PaperlessTag {
  id: number;
  name: string;
  color?: string | null;
  colour?: string | null;
  text_color?: string | null;
  parent?: number | null;
}

/** A tag ID, a tag name, or an already-resolved tag. */
export type TagRef = number | string | PaperlessTag;

export interface TagIndex {
  tags: PaperlessTag[];
  byId: Map<number, PaperlessTag>;
  byName: Map<string, PaperlessTag>;
}

/** Index one or more catalogs; later catalogs win, but missing values retain known values. */
export function indexTags(...catalogs: (PaperlessTag[] | undefined)[]): TagIndex {
  const byId = new Map<number, PaperlessTag>();
  for (const catalog of catalogs) {
    for (const tag of catalog ?? []) {
      const merged = { ...byId.get(tag.id) } as PaperlessTag;
      for (const [key, value] of Object.entries(tag)) {
        if (value !== undefined && (value !== null || key === 'parent')) Object.assign(merged, { [key]: value });
      }
      byId.set(tag.id, merged);
    }
  }
  const tags = [...byId.values()];
  return { tags, byId, byName: new Map(tags.map((tag) => [tag.name, tag])) };
}

export function resolveTag(ref: TagRef, index: TagIndex): PaperlessTag {
  if (typeof ref === 'number') return index.byId.get(ref) ?? { id: ref, name: `Tag #${ref}` };
  if (typeof ref === 'string') return index.byName.get(ref) ?? { id: -1, name: ref };
  return { ...index.byId.get(ref.id), ...ref, parent: ref.parent === undefined ? index.byId.get(ref.id)?.parent : ref.parent };
}

/** Parents of a tag, root first. */
export function tagAncestors(tag: PaperlessTag, index: TagIndex): PaperlessTag[] {
  const ancestors: PaperlessTag[] = [];
  const seen = new Set([tag.id]);
  let parentId = tag.parent;
  while (parentId != null && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = index.byId.get(parentId);
    if (!parent) break;
    ancestors.unshift(parent);
    parentId = parent.parent;
  }
  return ancestors;
}

export function tagPath(tag: PaperlessTag, index: TagIndex): string {
  return [...tagAncestors(tag, index), tag].map((item) => item.name).join(' › ');
}

/** Resolve tags and drop any parent already implied by one of its assigned children. */
export function visibleTags(refs: TagRef[], index: TagIndex): PaperlessTag[] {
  const tags = refs.map((ref) => resolveTag(ref, index));
  const implied = new Set(tags.flatMap((tag) => tagAncestors(tag, index).map((parent) => parent.id)));
  return tags.filter((tag) => !implied.has(tag.id));
}

/** All tags with their depth, children listed directly under their parent. */
export function tagTree(index: TagIndex): { tag: PaperlessTag; depth: number }[] {
  const children = new Map<number | null, PaperlessTag[]>();
  for (const tag of index.tags) {
    const parent = tag.parent != null && index.byId.has(tag.parent) ? tag.parent : null;
    children.set(parent, [...(children.get(parent) ?? []), tag]);
  }
  const result: { tag: PaperlessTag; depth: number }[] = [];
  const visit = (parent: number | null, depth: number) => {
    for (const tag of [...(children.get(parent) ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
      result.push({ tag, depth });
      visit(tag.id, depth + 1);
    }
  };
  visit(null, 0);
  return result;
}

function hexColour(raw: string | null | undefined): string | null {
  const match = raw?.trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!match) return null;
  return `#${match[1].length === 3 ? match[1].split('').map((digit) => digit + digit).join('') : match[1]}`;
}

export function tagColour(tag?: PaperlessTag): string | null {
  return hexColour(tag?.colour) ?? hexColour(tag?.color);
}

export function tagTextColour(tag?: PaperlessTag): string | null {
  const colour = tagColour(tag);
  if (!colour) return null;
  const preferred = hexColour(tag?.text_color);
  if (preferred) return preferred;
  const [r, g, b] = [1, 3, 5].map((start) => Number.parseInt(colour.slice(start, start + 2), 16));
  return (r * 299 + g * 587 + b * 114) / 1000 > 150 ? '#172033' : '#ffffff';
}
