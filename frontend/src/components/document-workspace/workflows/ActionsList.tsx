import type { ReactNode } from 'react';
import { Button } from '../../ui';

export interface ActionListRow {
  key: string;
  title: string;
  detail: string;
  reason: ReactNode;
  due: string;
  amount: string;
  /** Unresolved actions the bulk bar applies to; empty rows cannot be selected. */
  actionIds: number[];
  payIds: number[];
}

export interface ActionListSection {
  key: string;
  heading: ReactNode;
  open: boolean;
  rows: ActionListRow[];
}

export default function ActionsList({
  sections,
  selected,
  onSelectedChange,
  onOpen,
  selectable,
  busy,
  onCheck,
  onComplete,
  onDismiss,
  onSnooze,
}: {
  sections: ActionListSection[];
  selected: string[];
  onSelectedChange: (keys: string[]) => void;
  onOpen: (key: string) => void;
  selectable: boolean;
  busy: boolean;
  onCheck: (actionIds: number[]) => void;
  onComplete: (actionIds: number[]) => void;
  onDismiss: (actionIds: number[]) => void;
  onSnooze: (actionIds: number[]) => void;
}) {
  const picked = sections.flatMap((section) => section.rows).filter((row) => selected.includes(row.key));
  const actionIds = picked.flatMap((row) => row.actionIds);
  const payIds = picked.flatMap((row) => row.payIds);
  const columns = selectable ? 5 : 4;

  return (
    <>
      {picked.length ? (
        <div className="action-list-bulk" role="region" aria-label="Selected actions">
          <strong>{picked.length} selected · {actionIds.length} {actionIds.length === 1 ? 'action' : 'actions'}</strong>
          <Button size="sm" disabled={busy || !payIds.length} onClick={() => onCheck(payIds)}>Check for payment ({payIds.length})</Button>
          <Button size="sm" disabled={busy} onClick={() => onComplete(actionIds)}>Mark done</Button>
          <Button size="sm" disabled={busy} onClick={() => onDismiss(actionIds)}>Won't do</Button>
          <Button size="sm" disabled={busy} onClick={() => onSnooze(actionIds)}>Remind next Monday</Button>
          <Button size="sm" variant="ghost" onClick={() => onSelectedChange([])}>Clear selection</Button>
        </div>
      ) : null}
      <div className="action-list-scroll">
        <table className="action-list">
          <thead>
            <tr>
              {selectable ? <th scope="col"><span className="sr-only">Select</span></th> : null}
              <th scope="col">Document</th>
              <th scope="col">Why it's here</th>
              <th scope="col">Due</th>
              <th scope="col" className="numeric">Amount</th>
            </tr>
          </thead>
          {sections.map((section) => {
            const keys = section.rows.filter((row) => row.actionIds.length).map((row) => row.key);
            return (
              <tbody key={section.key}>
                {section.heading ? (
                  <tr className="action-list-section">
                    <td colSpan={columns}>
                      {section.heading}
                      {selectable && keys.length ? (
                        <button type="button" className="action-list-select-all"
                          onClick={() => onSelectedChange([...new Set([...selected, ...keys])])}>
                          Select all {keys.length}
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ) : null}
                {section.open ? section.rows.map((row) => (
                  <tr key={row.key}>
                    {selectable ? (
                      <td>
                        {row.actionIds.length ? (
                          <input type="checkbox" aria-label={`Select ${row.title}`} checked={selected.includes(row.key)}
                            onChange={(event) => onSelectedChange(event.target.checked
                              ? [...selected, row.key]
                              : selected.filter((key) => key !== row.key))} />
                        ) : null}
                      </td>
                    ) : null}
                    <td>
                      <button type="button" className="action-list-open" onClick={() => onOpen(row.key)}>{row.title}</button>
                      <small>{row.detail}</small>
                    </td>
                    <td>{row.reason}</td>
                    <td>{row.due}</td>
                    <td className="numeric">{row.amount}</td>
                  </tr>
                )) : null}
              </tbody>
            );
          })}
        </table>
      </div>
    </>
  );
}
