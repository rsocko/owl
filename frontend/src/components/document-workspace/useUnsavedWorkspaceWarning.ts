import { useContext, useEffect } from 'react';
import { WorkspaceNavigationContext } from './WorkspaceNavigationGuard';

export default function useUnsavedWorkspaceWarning(dirty: boolean) {
  const navigation = useContext(WorkspaceNavigationContext);
  useEffect(() => {
    navigation?.setDirty(dirty);
    return () => navigation?.setDirty(false);
  }, [dirty, navigation]);
  useEffect(() => {
    if (!dirty) return undefined;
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
  }, [dirty, navigation]);
}
