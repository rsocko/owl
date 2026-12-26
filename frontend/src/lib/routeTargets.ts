export function legacySourceTarget(correspondentId?: string, search = ''): string {
  return `${correspondentTarget(correspondentId)}${search}`;
}

export function correspondentTarget(id?: string | number): string {
  return id === undefined ? '/correspondents-home' : `/correspondents-home/${encodeURIComponent(id)}`;
}

export function schedulePolicyTarget(sourceId: string | number, search = ''): string {
  return `${correspondentTarget(sourceId)}/schedule-policy${search}`;
}
