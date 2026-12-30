import { getIconUrl, parseIconValue } from '@rsocko/icon-picker/core';
import { IconRenderer } from '@rsocko/icon-picker/renderer';
import '@rsocko/icon-picker/styles.css';
import { Building2 } from 'lucide-react';
import { DynamicIcon, iconNames } from 'lucide-react/dynamic';
import { useState } from 'react';
import brandIcons from 'simple-icons/icons.json';

export function splitIcon(value?: string | null) {
  const match = value?.match(/^(.+)@(#[0-9a-f]{6})$/i);
  return { icon: match?.[1] ?? value ?? null, color: match?.[2] };
}

export const brandAssetBase = 'https://cdn.jsdelivr.net/npm/simple-icons@v16/icons/';
const brandColors = new Map(brandIcons.map(({ slug, hex }) => [slug, `#${hex}`]));

export function brandAsset(url: string) {
  const slug = /^https:\/\/cdn\.simpleicons\.org\/([a-z0-9]+)$/i.exec(url)?.[1];
  return slug ? `${brandAssetBase}${slug.toLowerCase()}.svg` : undefined;
}

function BrandIcon({ url, originalUrl, color }: { url: string; originalUrl: string; color?: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Building2 size={24} />;
  if (!color) return <img src={originalUrl} alt="" width={24} height={24} referrerPolicy="no-referrer"
    onError={(event) => {
      if (event.currentTarget.src !== url) event.currentTarget.src = url;
      else setFailed(true);
    }} />;
  return <span className="correspondent-brand-icon" style={{ color, maskImage: `url("${url}")` }}>
    <img src={url} alt="" width={0} height={0} referrerPolicy="no-referrer" onError={() => setFailed(true)} />
  </span>;
}

export function CorrespondentIcon({ value, correspondentId, revision, imageUrl }: { value?: string | null; correspondentId?: number; revision?: string; imageUrl?: string }) {
  if (value === 'upload' && (correspondentId || imageUrl)) return <span className="correspondent-icon" aria-hidden="true">
    <img className="correspondent-uploaded-icon"
      src={`${imageUrl ?? `/api/sources/${correspondentId}/custom-icon`}?revision=${encodeURIComponent(revision ?? '')}`} alt="" />
  </span>;
  const { icon, color } = splitIcon(value);
  const parsed = parseIconValue(icon);
  if (parsed?.source === 'lucide') {
    const name = iconNames.find((item) => item === parsed.name);
    if (name) return <span className="correspondent-icon" aria-hidden="true"><DynamicIcon name={name} color={color} size={24} /></span>;
  }
  if (parsed?.source === 'si') {
    const originalUrl = getIconUrl(parsed);
    const url = brandAsset(originalUrl ?? '');
    if (url && originalUrl) {
      const slug = url.slice(brandAssetBase.length, -4);
      return <span className="correspondent-icon" aria-hidden="true"><BrandIcon key={url} url={url} originalUrl={originalUrl} color={color ?? brandColors.get(slug)} /></span>;
    }
  }
  return <span className="correspondent-icon" aria-hidden="true">
    <IconRenderer value={icon === 'upload' ? null : icon} color={color} size={24} label="" fallback={<Building2 size={24} />} />
  </span>;
}
