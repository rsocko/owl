import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from './ui';
import { endpoints } from '../lib/api';
import type { PaidFromSuggestion, SourceDocument } from '../lib/documentSources';

type Props = {
  seriesId: string;
  documents: SourceDocument[];
  selectedAccountId: string;
  selectableAccountIds: string[];
  disabled?: boolean;
  onUse: (accountId: string) => void;
};

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

export default function PaidFromLookup({ seriesId, documents, selectedAccountId, selectableAccountIds, disabled, onUse }: Props) {
  const [result, setResult] = useState<PaidFromSuggestion | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const find = async () => {
    setLoading(true);
    setError('');
    setResult(null);
    try {
      setResult(await endpoints.documentSources.paidFromSuggestion(seriesId));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The request could not be completed.');
    } finally {
      setLoading(false);
    }
  };
  const title = (id: number) => documents.find((document) => document.id === id)?.title || `Document #${id}`;

  return (
    <div className="series-paid-from-lookup">
      <Button type="button" disabled={disabled || loading} onClick={() => void find()}>
        {loading ? 'Checking recorded payments…' : 'Find from recorded payments'}
      </Button>
      {error ? <p className="series-settings-error" role="alert">Recorded payments could not be checked: {error}</p> : null}
      <div aria-live="polite">
        {result ? <>
          {!result.accounts.length ? <p>No recorded posted payment for this series’ documents names an account. This does not mean nothing was paid: only payments already recorded or confirmed are checked.</p> : null}
          {result.accounts.length > 1 ? <p>Recorded payments name more than one account. Choose the one this series normally uses.</p> : null}
          {result.accounts.length ? <ul>
            {result.accounts.map((account) => {
              const name = `${account.account_display_name}${account.account_last_four ? ` · ending ${account.account_last_four}` : ''}`;
              const accountId = account.account_id && selectableAccountIds.includes(account.account_id) ? account.account_id : null;
              const latest = account.transactions[0]?.transaction_date;
              return <li key={name}>
                <div className="series-paid-from-account">
                  <strong>{name}</strong>
                  {accountId === null ? null : accountId === selectedAccountId
                    ? <span>Selected in Paid From</span>
                    : <Button type="button" disabled={disabled} aria-label={`Use ${name}`} onClick={() => onUse(accountId)}>Use this account</Button>}
                </div>
                {accountId === null ? <p>These details do not match exactly one active Tyrion account. If you recognize it, choose it in Paid From.</p> : null}
                <details>
                  <summary>{plural(account.transactions.length, 'recorded payment')}{latest ? `, latest ${latest}` : ''}</summary>
                  <ul>
                    {account.transactions.map((transaction, index) => <li key={index}>
                      {transaction.transaction_date ?? 'Date unknown'}{': '}
                      {transaction.document_ids.map((id, position) => <span key={id}>{position ? ', ' : ''}<Link to={`/document-views/${id}`} target="_blank" rel="noreferrer">{title(id)}</Link></span>)}
                    </li>)}
                  </ul>
                </details>
              </li>;
            })}
          </ul> : null}
          {result.unidentified_count ? <p>{plural(result.unidentified_count, 'recorded payment')} did not include an account.</p> : null}
        </> : null}
      </div>
    </div>
  );
}
