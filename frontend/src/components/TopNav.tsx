import { useCallback, useEffect, useRef, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { FileText, Menu, Moon, Sun, X } from 'lucide-react';
import { useTheme } from '../hooks/useTheme';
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
    label: 'Documents',
    items: [
      { to: '/document-views', label: 'Document Views' },
      { to: '/series', label: 'Series' },
      { to: '/correspondents-home', label: 'Correspondents' },
      { to: '/attention', label: 'All attention' },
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
      <NavLink className="topnav-brand" to="/" aria-label="OWL home"><FileText size={17} aria-hidden="true" /> OWL</NavLink>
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
                  {entry.items.map((item) => (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end
                      className={() => `topnav-link ${isItemActive(item) ? 'active' : ''}`}
                      onClick={closeMenus}
                    >
                      {item.label}
                    </NavLink>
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
                      {entry.items.map((item) => (
                        <NavLink
                          key={item.to}
                          to={item.to}
                          end
                          className={() => `topnav-link ${isItemActive(item) ? 'active' : ''}`}
                          onClick={closeMenus}
                        >
                          {item.label}
                        </NavLink>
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
