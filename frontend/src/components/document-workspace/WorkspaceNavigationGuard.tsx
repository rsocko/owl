import { createContext, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useBlocker, useNavigate } from 'react-router-dom';

export const WorkspaceNavigationContext = createContext<{
  setDirty: (dirty: boolean, source: symbol) => void;
  approveNavigation: (url: string) => void;
} | null>(null);

export function WorkspaceNavigationProvider({ children }: { children: ReactNode }) {
  const [dirty, setDirty] = useState(false);
  const dirtySources = useRef(new Set<symbol>());
  const setSourceDirty = useCallback((value: boolean, source: symbol) => {
    if (value) dirtySources.current.add(source);
    else dirtySources.current.delete(source);
    setDirty(dirtySources.current.size > 0);
  }, []);
  const approvedLink = useRef('');
  const navigate = useNavigate();
  const approveNavigation = useCallback((url: string) => {
    const target = new URL(url, window.location.href);
    if (target.origin !== window.location.origin) return;
    const destination = target.hash.startsWith('#/')
      ? target.hash.slice(1)
      : `${target.pathname}${target.search}${target.hash}`;
    approvedLink.current = destination;
    window.setTimeout(() => {
      if (approvedLink.current === destination) approvedLink.current = '';
    }, 0);
  }, []);
  const blocker = useBlocker(({ currentLocation, nextLocation, historyAction }) => {
    if (!dirty) return false;
    const target = `${nextLocation.pathname}${nextLocation.search}${nextLocation.hash}`;
    if (approvedLink.current === target) {
      approvedLink.current = '';
      return false;
    }
    return currentLocation.pathname !== nextLocation.pathname
      || (historyAction === 'POP' && (
        currentLocation.search !== nextLocation.search || currentLocation.hash !== nextLocation.hash
      ));
  });
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (window.confirm('Leave this workspace and discard unsaved changes?')) blocker.proceed();
    else blocker.reset();
  }, [blocker]);
  useEffect(() => {
    const navigateHashLink = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor || (anchor.target && anchor.target !== '_self') || anchor.hasAttribute('download')) return;
      const target = new URL(anchor.href, window.location.href);
      if (target.origin !== window.location.origin || target.pathname !== window.location.pathname
        || target.search !== window.location.search || !target.hash.startsWith('#/')) return;
      event.preventDefault();
      void navigate(target.hash.slice(1));
    };
    document.addEventListener('click', navigateHashLink);
    return () => document.removeEventListener('click', navigateHashLink);
  }, [navigate]);
  const value = useMemo(() => ({ setDirty: setSourceDirty, approveNavigation }), [approveNavigation, setSourceDirty]);
  return <WorkspaceNavigationContext.Provider value={value}>{children}</WorkspaceNavigationContext.Provider>;
}
