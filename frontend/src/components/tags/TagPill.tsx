import { X } from 'lucide-react';
import type { CSSProperties } from 'react';
import { resolveTag, tagColour, tagPath, tagTextColour, visibleTags, type PaperlessTag, type TagRef } from '../../lib/tags';
import { Tooltip, TooltipProvider } from '../ui';
import { useTagIndex } from './tagCatalog';
import './tags.css';

export interface TagPillProps {
  tag: TagRef;
  catalog?: PaperlessTag[];
  /** `sm` marks a parent with a colour stub; `md` spells the parent out. */
  size?: 'sm' | 'md';
  onRemove?: () => void;
  disabled?: boolean;
  /** Keyboard access to the path tooltip. Leave off inside links and buttons. */
  focusable?: boolean;
}

function colours(tag: PaperlessTag): CSSProperties | undefined {
  const background = tagColour(tag);
  return background ? { backgroundColor: background, color: tagTextColour(tag) ?? undefined } : undefined;
}

export function TagPill({ tag: ref, catalog, size = 'sm', onRemove, disabled, focusable }: TagPillProps) {
  const index = useTagIndex(catalog);
  const tag = resolveTag(ref, index);
  const parent = tag.parent == null ? undefined : index.byId.get(tag.parent);
  const path = parent ? tagPath(tag, index) : null;
  const pill = (
    <span
      className={`tag-pill tag-pill--${size}${onRemove ? ' tag-pill--removable' : ''}`}
      style={colours(tag)}
      title={path ? undefined : tag.name}
      tabIndex={path && focusable ? 0 : undefined}
    >
      {parent && size === 'md' ? <span className="tag-pill-parent" style={colours(parent)}>{parent.name}</span> : null}
      {parent && size === 'sm' ? (
        <>
          <span className="tag-pill-stub" style={colours(parent)} aria-hidden="true" />
          <span className="tag-pill-sr-only">{parent.name} › </span>
        </>
      ) : null}
      <span className="tag-pill-name">{tag.name}</span>
      {onRemove ? (
        <button
          type="button"
          className="tag-pill-remove"
          aria-label={`Remove ${tag.name}`}
          disabled={disabled}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onRemove();
          }}
        >
          <X size={13} aria-hidden="true" />
        </button>
      ) : null}
    </span>
  );
  return path ? <TooltipProvider><Tooltip label={path}>{pill}</Tooltip></TooltipProvider> : pill;
}

export function TagList({ tags, catalog, size = 'sm', focusable, className, label = 'Tags' }: {
  tags: TagRef[];
  catalog?: PaperlessTag[];
  size?: 'sm' | 'md';
  focusable?: boolean;
  className?: string;
  label?: string;
}) {
  const index = useTagIndex(catalog);
  if (!tags.length) return null;
  return (
    <span className={className ? `tag-list ${className}` : 'tag-list'} role="group" aria-label={label}>
      {visibleTags(tags, index).map((tag, position) => (
        <TagPill key={tag.id > 0 ? tag.id : `${tag.name}-${position}`} tag={tag} catalog={catalog} size={size} focusable={focusable} />
      ))}
    </span>
  );
}
