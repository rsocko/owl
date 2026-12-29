import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import AutoAnalyzeToggle from './document-workspace/AutoAnalyzeToggle';
import { Card } from './ui';

export default function DocumentComparisonSettings() {
  const [autoAnalyze, setAutoAnalyze] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const settings = await endpoints.duplicates.comparisonSettings();
        if (active) setAutoAnalyze(settings.auto_analyze);
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'Comparison settings unavailable.');
      }
    };
    void load();
    return () => { active = false; };
  }, []);

  const change = async (enabled: boolean) => {
    setSaving(true);
    setError('');
    try {
      setAutoAnalyze((await endpoints.duplicates.saveComparisonSettings(enabled)).auto_analyze);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Comparison settings could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return <Card title="Document comparison">
    <AutoAnalyzeToggle label="Auto-analyze document comparisons" checked={autoAnalyze === true}
      disabled={autoAnalyze === null || saving} onChange={(enabled) => void change(enabled)} />
    {error ? <p role="alert">{error}</p> : null}
  </Card>;
}
