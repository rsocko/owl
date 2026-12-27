import { Building2 } from 'lucide-react';
import { DynamicIcon, iconNames } from 'lucide-react/dynamic';
import { parseIconValue } from '@rsocko/icon-picker/core';

export function CorrespondentIcon({ value, correspondentId, revision }: { value?: string | null; correspondentId?: number; revision?: string }) {
  if (value === 'upload' && correspondentId) return <span className="correspondent-icon" aria-hidden="true">
    <img className="correspondent-uploaded-icon"
      src={`/api/sources/${correspondentId}/custom-icon?revision=${encodeURIComponent(revision ?? '')}`} alt="" />
  </span>;
  const parsed = parseIconValue(value);
  if (parsed?.source === 'lucide') {
    const name = iconNames.find((item) => item === parsed.name);
    if (name) return <span className="correspondent-icon" aria-hidden="true"><DynamicIcon name={name} size={24} /></span>;
  }
  if (parsed?.source === 'emoji') return <span className="correspondent-icon" aria-hidden="true">{parsed.name}</span>;
  return <span className="correspondent-icon" aria-hidden="true"><Building2 size={24} /></span>;
}
