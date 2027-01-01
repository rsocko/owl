import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { endpoints } from '../../lib/api';

export type PdfViewer = 'browser' | 'owl';

type ViewerSettings = {
  /** Null until the saved setting has loaded, so previews don't open one viewer and then swap. */
  defaultViewer: PdfViewer | null;
  saveDefaultViewer: (viewer: PdfViewer) => Promise<void>;
};

const ViewerContext = createContext<ViewerSettings>({
  defaultViewer: 'browser',
  saveDefaultViewer: async () => { throw new Error('Viewer settings are unavailable.'); },
});

export function ViewerSettingsProvider({ children }: { children: ReactNode }) {
  const [defaultViewer, setDefaultViewer] = useState<PdfViewer | null>(null);

  useEffect(() => {
    let active = true;
    // The browser viewer always works, so it stands in if the setting can't be read.
    endpoints.viewerSettings.get()
      .then((settings) => { if (active) setDefaultViewer(settings.default_pdf_viewer); })
      .catch(() => { if (active) setDefaultViewer('browser'); });
    return () => { active = false; };
  }, []);

  const saveDefaultViewer = useCallback(async (viewer: PdfViewer) => {
    const settings = await endpoints.viewerSettings.update(viewer);
    setDefaultViewer(settings.default_pdf_viewer);
  }, []);

  return <ViewerContext.Provider value={{ defaultViewer, saveDefaultViewer }}>{children}</ViewerContext.Provider>;
}

export function useViewerSettings() {
  return useContext(ViewerContext);
}
