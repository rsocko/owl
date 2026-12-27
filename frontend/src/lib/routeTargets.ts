export function legacySourceTarget(correspondentId?: string, search = ''): string {
  return `${correspondentTarget(correspondentId)}${search}`;
}

export function correspondentTarget(id?: string | number): string {
  return id === undefined ? '/correspondents-home' : `/correspondents-home/${encodeURIComponent(id)}`;
}
