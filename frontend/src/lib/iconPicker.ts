import type { ParsedIcon } from '@rsocko/icon-picker/core';
import type { SyntheticEvent } from 'react';
import { brandAsset, brandAssetBase } from '../components/CorrespondentIcon';

export function supportsColor(icon: ParsedIcon) {
  return icon.source !== 'emoji' && icon.source !== 'dash';
}

export function withColor(icon: string, parsed: ParsedIcon, color?: string) {
  return color && supportsColor(parsed) ? `${icon}@${color}` : icon;
}

export function recoverPickerBrand(event: SyntheticEvent) {
  const image = event.target;
  if (!(image instanceof HTMLImageElement)) return;
  const alternate = brandAsset(image.src);
  if (alternate) image.src = alternate;
  else if (image.src.startsWith(brandAssetBase)) image.dataset.unavailable = '';
}
