import { useId } from 'react';

const HELP = 'Runs AI automatically the first time you open a pair, or after either file changes. Saved results are reused. Page images are sent to your configured model provider.';

// A CSS tooltip stays visible inside a modal dialog, which a portal tooltip would render behind.
export default function AutoAnalyzeToggle({ label, checked, disabled, onChange, inDialog = false }: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (enabled: boolean) => void;
  inDialog?: boolean;
}) {
  const tip = useId();
  return <span className={inDialog ? 'auto-analyze in-dialog' : 'auto-analyze'}>
    <label><input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />{label}</label>
    <span className="auto-analyze-info" tabIndex={0} aria-label="About automatic analysis" aria-describedby={tip}>i
      <span role="tooltip" id={tip}>{HELP}{inDialog ? ' Also in Settings → Documents & automation.' : ''}</span>
    </span>
  </span>;
}
