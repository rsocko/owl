import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { namingRules, type NamingDraft, type NamingPreview } from '../../lib/namingRules';
import { Button } from '../ui';
import TitleChoicePicker, { resolvedTitle } from '../TitleChoicePicker';

type Result = { key: string; preview?: NamingPreview; error?: string };

export default function NamingRuleSuggestion({ draft, title, disabled, onApply }: {
  draft: NamingDraft;
  title: string;
  disabled: boolean;
  onApply: (title: string, draft: NamingDraft) => void;
}) {
  const key = JSON.stringify(draft);
  const [result, setResult] = useState<Result | null>(null);
  const [retry, setRetry] = useState(0);
  const [choices, setChoices] = useState<{ key: string; selected: Record<string, string> }>({ key: '', selected: {} });

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      const requestDraft: NamingDraft = JSON.parse(key);
      void namingRules.preview(requestDraft).then(preview => {
        if (active) setResult({ key, preview });
      }).catch((error: unknown) => {
        if (active) setResult({ key, error: error instanceof Error ? error.message : 'Please try again.' });
      });
    }, 300);
    return () => { active = false; window.clearTimeout(timer); };
  }, [key, retry]);

  if (!result || result.key !== key) return <p className="text-muted">Checking title rules...</p>;
  if (result.error) return <p role="alert">Title rules could not be checked. {result.error} <Button size="sm" onClick={() => setRetry(value => value + 1)}>Retry</Button></p>;
  const preview = result.preview;
  if (!preview || preview.status === 'none') return null;
  if (preview.status === 'series') return <p>Series naming takes precedence. <Link to={`/coverage/series/${encodeURIComponent(preview.series_id)}`}>Review titles in {preview.series_name}</Link></p>;
  if (preview.status === 'conflict') return <p role="status">Title rule conflict: {preview.reason} {preview.rule_names?.join(', ')}</p>;
  if (preview.status === 'missing') {
    if (!preview.title_resolution) return <p role="status">{preview.rule_name}: title suggestion needs {preview.missing_fields?.join(', ') || preview.reason || 'more information'}.</p>;
    const selected = choices.key === key ? choices.selected : {};
    const suggested = resolvedTitle(preview.title_resolution, selected);
    return <div><p>{preview.rule_name}: choose values for the title.</p>
      <TitleChoicePicker disabled={disabled} resolution={preview.title_resolution} selected={selected} onChange={next => setChoices({ key, selected: next })} />
      <Button size="sm" disabled={disabled || !suggested || suggested === title} onClick={() => { if (suggested) onApply(suggested, JSON.parse(key) as NamingDraft); }}>Use suggested title</Button>
    </div>;
  }
  if (preview.title === title) return null;
  return <p>Suggested title from {preview.rule_name}: <strong>{preview.title}</strong>{' '}
    <Button size="sm" disabled={disabled} onClick={() => onApply(preview.title, JSON.parse(key) as NamingDraft)}>Use suggested title</Button>
  </p>;
}
