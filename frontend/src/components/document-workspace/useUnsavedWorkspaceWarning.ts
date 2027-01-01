import { useContext, useEffect, useRef } from 'react';
import { WorkspaceNavigationContext } from './WorkspaceNavigationGuard';

export default function useUnsavedWorkspaceWarning(dirty: boolean, enabled = true) {
  const navigation = useContext(WorkspaceNavigationContext);
  const source = useRef(Symbol('workspace'));
  useEffect(() => {
    if (!enabled) return undefined;
    navigation?.setDirty(dirty, source.current);
    return () => navigation?.setDirty(false, source.current);
  }, [dirty, enabled, navigation]);
  useEffect(() => {
    if (!enabled || !dirty) return undefined;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor || anchor.target && anchor.target !== '_self' || anchor.hasAttribute('download')) return;
      if (anchor.href === window.location.href) return;
      if (!window.confirm('Leave this workspace and discard unsaved changes?')) {
        event.preventDefault();
        event.stopPropagation();
      } else {
        navigation?.approveNavigation(anchor.href);
      }
    };
    window.addEventListener('beforeunload', beforeUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, [dirty, enabled, navigation]);
}
