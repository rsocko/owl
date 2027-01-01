import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { ChevronDown, ChevronRight, Menu, Moon, Sun, X } from 'lucide-react';
import { useTheme } from '../hooks/useTheme';
import owlMark from '../assets/owl-mark.svg';
import { endpoints } from '../lib/api';
import GlobalDocumentSearch from './GlobalDocumentSearch';

interface NavGroup {
  label: string;
  items: NavItem[];
}

interface NavItem {
  to: string;
  label: string;
}

type NavEntry = NavItem | NavGroup;

const NAV_ENTRIES: NavEntry[] = [
  { to: '/', label: 'Overview' },
  { to: '/inbox', label: 'Inbox' },
  { to: '/mobile-triage', label: 'Triage' },
  { to: '/actions', label: 'Actions' },
  { to: '/needs-review', label: 'Needs Review' },
  {
    label: 'Browse',
    items: [
      { to: '/document-views', label: 'Documents' },
      { to: '/imports', label: 'Imports' },
      { to: '/series', label: 'Series' },
      { to: '/document-groups', label: 'Document groups' },
      { to: '/correspondents-home', label: 'Correspondents' },
      { to: '/tyrion-relationships', label: 'Tyrion relationships' },
      { to: '/coverage', label: 'Document Coverage' },
      { to: '/corrections', label: 'Corrections' },
      { to: '/eob', label: 'EOB Matching' },
      { to: '/eob/benchmarks', label: 'Benchmarks' },
      { to: '/orphans', label: 'Orphans & Dupes' },
    ],
  },
  {
    label: 'Analytics',
    items: [
      { to: '/dashboard-view', label: 'Dashboard' },
      { to: '/ocr-quality', label: 'OCR Quality' },
      { to: '/insights', label: 'Insights' },
      { to: '/history', label: 'History' },
    ],
  },
  {
    label: 'Admin',
    items: [
      { to: '/actions/operations', label: 'Action Queue Operations' },
      { to: '/rules', label: 'Rules Config' },
      { to: '/settings', label: 'Settings' },
    ],
  },
];

function isNavGroup(entry: NavEntry): entry is NavGroup {
  return 'items' in entry;
}

type PinnedView = { id: number; name: string; show_on_dashboard?: boolean | null; show_in_sidebar?: boolean | null };

function DocumentShortcuts({ onNavigate, active, mobile, portalTarget }: {
  onNavigate: () => void;
  active: boolean;
  mobile: boolean;
  portalTarget: HTMLElement | null;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const rowRef = useRef<HTMLDivElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const submenuId = useId();

  useLayoutEffect(() => {
    if (!open || mobile) return;
    const updatePosition = () => {
      const rect = rowRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(240, window.innerWidth - 16);
      const height = Math.min(flyoutRef.current?.getBoundingClientRect().height ?? 0, window.innerHeight - 16);
      setPosition({
        left: rect.right + width <= window.innerWidth - 8 ? rect.right : Math.max(8, rect.left - width),
        top: Math.max(8, Math.min(rect.top, window.innerHeight - height - 8)),
      });
    };
    updatePosition();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updatePosition);
    if (flyoutRef.current) observer?.observe(flyoutRef.current);
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      observer?.disconnect();
    };
  }, [open, mobile]);

  const submenu = <div ref={flyoutRef} id={submenuId}
    className={mobile ? 'topnav-document-submenu' : 'topnav-document-flyout'}
    style={mobile ? undefined : { left: position.left, top: position.top }}
    onKeyDown={(event) => {
      if (event.key === 'ArrowLeft' && !mobile) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        toggleRef.current?.focus();
      }
    }}>
      <Link to="/document-views" className="topnav-link" onClick={onNavigate}>All documents</Link>
      <PinnedViewShortcuts onNavigate={onNavigate} />
    </div>;
  return <div className="topnav-documents" ref={rowRef}
    onMouseEnter={() => { if (!mobile) setOpen(true); }}
    onMouseLeave={() => {
      if (!mobile && !rowRef.current?.contains(document.activeElement) && !flyoutRef.current?.contains(document.activeElement)) setOpen(false);
    }}
    onBlur={(event) => {
      if (!mobile && !event.currentTarget.contains(event.relatedTarget) && !flyoutRef.current?.contains(event.relatedTarget)) setOpen(false);
    }}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && open) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        toggleRef.current?.focus();
      } else if (event.key === 'ArrowRight' && !mobile) {
        event.preventDefault();
        setOpen(true);
        window.requestAnimationFrame(() => flyoutRef.current?.querySelector<HTMLAnchorElement>('a')?.focus());
      }
    }}>
    <div className="topnav-documents-row">
      <Link to="/document-views" className={`topnav-link ${active ? 'active' : ''}`} onClick={onNavigate}>Documents</Link>
      <button ref={toggleRef} type="button" className="topnav-documents-toggle"
        aria-label="Document shortcuts" aria-expanded={open} aria-controls={open ? submenuId : undefined}
        onClick={() => setOpen((current) => !current)}>
        {mobile ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
      </button>
    </div>
    {open && (mobile ? submenu : portalTarget ? createPortal(submenu, portalTarget) : null)}
  </div>;
}

function PinnedViewShortcuts({ onNavigate }: { onNavigate: () => void }) {
  const location = useLocation();
  const [views, setViews] = useState<PinnedView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setViews(null);
    setError(null);
    void endpoints.documentViews.browseCatalog()
      .then((response) => {
        const catalog = response as { views?: PinnedView[] };
        if (!Array.isArray(catalog?.views)) throw new Error('Invalid view catalog.');
        if (active) setViews(catalog.views);
      })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Please try again.'); });
    return () => { active = false; };
  }, [revision]);

  const pinned = views?.filter((view) => view.show_on_dashboard || view.show_in_sidebar) ?? [];
  const incomplete = views?.some((view) => view.show_on_dashboard == null || view.show_in_sidebar == null);
  return <section className="topnav-pinned" aria-label="Pinned views">
    <span className="topnav-section-label">Pinned views</span>
    {!views && !error ? <p role="status">Loading views…</p> : null}
    {error ? <div role="alert"><p>Views could not load. {error}</p><button type="button" onClick={() => setRevision((value) => value + 1)}>Retry views</button></div> : null}
    {views && !pinned.length && !incomplete ? <p>No pinned views.</p> : null}
    {pinned.map((view) => {
      const active = location.pathname === '/document-views' && new URLSearchParams(location.search).get('saved_view') === String(view.id);
      return <Link key={view.id} className={`topnav-link ${active ? 'active' : ''}`} aria-current={active ? 'page' : undefined} to={`/document-views?saved_view=${encodeURIComponent(view.id)}`} onClick={onNavigate}>{view.name}</Link>;
    })}
    {incomplete ? <p>Some pin visibility is unavailable. Open All documents to see every saved view.</p> : null}
  </section>;
}

export function TopNav() {
  const { theme, toggle } = useTheme();
  const location = useLocation();
  const navRef = useRef<HTMLElement>(null);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [expandedMobileGroups, setExpandedMobileGroups] = useState<string[]>([]);

  const isItemActive = useCallback((item: NavItem) => {
    if (item.to === '/') {
      return location.pathname === '/';
    }
    if (item.to === '/series' && location.pathname.startsWith('/coverage/series/')) return true;
    if (item.to === '/coverage' && location.pathname.startsWith('/coverage/series/')) return false;

    return location.pathname === item.to || location.pathname.startsWith(`${item.to}/`);
  }, [location.pathname]);

  const isGroupActive = useCallback((group: NavGroup) => group.items.some(isItemActive), [isItemActive]);
  const isMenuItemActive = (item: NavItem) => isItemActive(item) && !(item.to === '/document-views' && location.search);

  const closeMenus = useCallback(() => {
    setOpenGroup(null);
    setIsMobileMenuOpen(false);
  }, []);

  useEffect(() => {
    closeMenus();
  }, [closeMenus, location.pathname, location.search]);

  useEffect(() => {
    if (!isMobileMenuOpen) {
      return;
    }

    const activeGroups = NAV_ENTRIES.filter(isNavGroup)
      .filter(isGroupActive)
      .map((group) => group.label);

    if (activeGroups.length === 0) {
      return;
    }

    setExpandedMobileGroups((current) => Array.from(new Set([...current, ...activeGroups])));
  }, [isGroupActive, isMobileMenuOpen]);

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      if (!navRef.current?.contains(event.target as Node)) {
        closeMenus();
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);

    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
    };
  }, [closeMenus]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || (!openGroup && !isMobileMenuOpen)) return;
      const trigger = isMobileMenuOpen
        ? navRef.current?.querySelector<HTMLButtonElement>('.topnav-hamburger')
        : navRef.current?.querySelector<HTMLButtonElement>('.topnav-group-toggle.open');
      closeMenus();
      trigger?.focus();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [closeMenus, isMobileMenuOpen, openGroup]);

  const handleGroupToggle = (label: string) => {
    setOpenGroup((current) => (current === label ? null : label));
  };

  const handleMobileGroupToggle = (label: string) => {
    setExpandedMobileGroups((current) =>
      current.includes(label) ? current.filter((groupLabel) => groupLabel !== label) : [...current, label],
    );
  };

  return (
    <nav className="topnav" ref={navRef} aria-label="Primary navigation">
      <NavLink className="topnav-brand" to="/" aria-label="OWL Document IQ home"><img src={owlMark} alt="" width="24" height="24" />OWL Document IQ</NavLink>
      <div className="topnav-links">
        {NAV_ENTRIES.map((entry) => {
          if (!isNavGroup(entry)) {
            return (
              <NavLink
                key={entry.to}
                to={entry.to}
                end={entry.to === '/'}
                className={({ isActive }) => `topnav-link ${isActive ? 'active' : ''}`}
                onClick={closeMenus}
              >
                {entry.label}
              </NavLink>
            );
          }

          const isOpen = openGroup === entry.label;
          const isActive = isGroupActive(entry);

          return (
            <div key={entry.label} className="topnav-group">
              <button
                type="button"
                className={`topnav-group-toggle topnav-link ${isActive ? 'active' : ''} ${isOpen ? 'open' : ''}`}
                onClick={() => handleGroupToggle(entry.label)}
                aria-expanded={isOpen}
              >
                {entry.label}
              </button>
              {isOpen ? (
                <div className="topnav-dropdown">
                  {entry.items.map((item) => item.to === '/document-views' ? (
                    <DocumentShortcuts key={item.to} onNavigate={closeMenus} active={isItemActive(item)} mobile={false} portalTarget={navRef.current} />
                  ) : (
                    <div key={item.to}>
                    <Link
                      to={item.to}
                      className={`topnav-link ${isMenuItemActive(item) ? 'active' : ''}`}
                      aria-current={isMenuItemActive(item) ? 'page' : undefined}
                      onClick={closeMenus}
                    >
                      {item.label}
                    </Link>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      <GlobalDocumentSearch />
      <div className="topnav-actions">
        <button
          type="button"
          className="topnav-hamburger"
          onClick={() => {
            setIsMobileMenuOpen((current) => !current);
            setOpenGroup(null);
          }}
          aria-expanded={isMobileMenuOpen}
          aria-controls="topnav-mobile-menu"
          aria-label={isMobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
        >
          <Menu size={19} aria-hidden="true" />
        </button>
        <button className="theme-toggle" onClick={toggle} aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}>
          {theme === 'dark' ? <Sun size={17} aria-hidden="true" /> : <Moon size={17} aria-hidden="true" />}
        </button>
      </div>
      {isMobileMenuOpen ? (
        <div className="topnav-mobile-menu" id="topnav-mobile-menu">
          <div className="topnav-mobile-menu-header">
            <span>Navigation</span>
            <button
              type="button"
              className="topnav-mobile-close"
              onClick={() => setIsMobileMenuOpen(false)}
              aria-label="Close navigation menu"
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
          <div className="topnav-mobile-links">
            {NAV_ENTRIES.map((entry) => {
              if (!isNavGroup(entry)) {
                return (
                  <NavLink
                    key={entry.to}
                    to={entry.to}
                    end={entry.to === '/'}
                    className={({ isActive }) => `topnav-link ${isActive ? 'active' : ''}`}
                    onClick={closeMenus}
                  >
                    {entry.label}
                  </NavLink>
                );
              }

              const isExpanded = expandedMobileGroups.includes(entry.label);

              return (
                <div key={entry.label} className="topnav-mobile-group">
                  <button
                    type="button"
                    className={`topnav-group-toggle topnav-link ${isGroupActive(entry) ? 'active' : ''} ${isExpanded ? 'open' : ''}`}
                    onClick={() => handleMobileGroupToggle(entry.label)}
                    aria-expanded={isExpanded}
                  >
                    {entry.label}
                  </button>
                  {isExpanded ? (
                    <div className="topnav-mobile-submenu">
                      {entry.items.map((item) => item.to === '/document-views' ? (
                        <DocumentShortcuts key={item.to} onNavigate={closeMenus} active={isItemActive(item)} mobile portalTarget={navRef.current} />
                      ) : (
                        <div key={item.to}>
                        <Link
                          to={item.to}
                          className={`topnav-link ${isMenuItemActive(item) ? 'active' : ''}`}
                          aria-current={isMenuItemActive(item) ? 'page' : undefined}
                          onClick={closeMenus}
                        >
                          {item.label}
                        </Link>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </nav>
  );
}
