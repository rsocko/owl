import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { endpoints } from '../lib/api';

type CurrencySettings = {
  defaultCurrency: string | null;
  saveCurrency: (currency: string) => Promise<void>;
};

const CurrencyContext = createContext<CurrencySettings>({
  defaultCurrency: 'USD',
  saveCurrency: async () => { throw new Error('Currency settings are unavailable.'); },
});

export function CurrencySettingsProvider({ children }: { children: ReactNode }) {
  const [defaultCurrency, setDefaultCurrency] = useState<string | null>(null);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    try {
      const settings = await endpoints.currencySettings.get();
      setDefaultCurrency(settings.default_currency);
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const saveCurrency = useCallback(async (currency: string) => {
    const settings = await endpoints.currencySettings.update(currency);
    setDefaultCurrency(settings.default_currency);
    setError(false);
  }, []);

  return <CurrencyContext.Provider value={{ defaultCurrency, saveCurrency }}>
    {error ? <p role="alert">Currency settings could not be loaded. <button type="button" onClick={() => void load()}>Retry</button></p> : null}
    {children}
  </CurrencyContext.Provider>;
}

export function useCurrencySettings() {
  return useContext(CurrencyContext);
}
