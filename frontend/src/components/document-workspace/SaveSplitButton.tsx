import * as Popover from '@radix-ui/react-popover';
import { ChevronDown, Save } from 'lucide-react';
import { useState } from 'react';
import { Button } from '../ui';

type SaveChoice = 'save' | 'next';
const STORAGE_KEY = 'owl_document_save_choice';

export default function SaveSplitButton({ disabled, canNext, onSave, variant, saving = false }: {
  disabled: boolean;
  canNext: boolean;
  onSave: (choice: SaveChoice) => void;
  variant?: 'primary';
  saving?: boolean;
}) {
  const [choice, setChoice] = useState<SaveChoice>(() =>
    window.sessionStorage.getItem(STORAGE_KEY) === 'next' ? 'next' : 'save');
  const [open, setOpen] = useState(false);
  const activeChoice = choice === 'next' && canNext ? 'next' : 'save';
  const choose = (next: SaveChoice) => {
    window.sessionStorage.setItem(STORAGE_KEY, next);
    setChoice(next);
    setOpen(false);
    onSave(next);
  };

  return <div className="save-split-button">
    <Button variant={variant} disabled={disabled || saving} aria-busy={saving} onClick={() => onSave(activeChoice)}>
      <Save size={16} aria-hidden="true" /> {saving ? 'Saving…' : activeChoice === 'next' ? 'Save & next' : 'Save changes'}
    </Button>
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button variant={variant} disabled={disabled || saving} aria-label="Choose save action" aria-expanded={open}>
          <ChevronDown size={16} aria-hidden="true" />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="workspace-popover save-split-menu" sideOffset={5} align="end">
          <button type="button" onClick={() => choose('save')}>Save changes</button>
          <button type="button" disabled={!canNext} onClick={() => choose('next')}>Save &amp; next</button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  </div>;
}
