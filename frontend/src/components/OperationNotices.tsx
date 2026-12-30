import { useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import { operations } from '../lib/operations';
import { Button } from './ui';
import '../styles/operation-notices.css';

export default function OperationNotices() {
  const notices = useSyncExternalStore(operations.subscribe, operations.snapshot);
  if (!notices.length) return null;

  return <aside className="operation-notices" aria-label="Operation notifications">
    {notices.map((notice) => <div className={`operation-notice is-${notice.state}`} key={notice.id}>
      <div role={notice.state === 'attention' ? 'alert' : 'status'} aria-live={notice.state === 'attention' ? 'assertive' : 'polite'}>
        <strong>{notice.title}</strong>
        <p>{notice.message}</p>
        {notice.state === 'running' ? <progress
          aria-label={`${notice.title} progress`}
          {...(notice.progress && notice.progress.total > 0
            ? { value: notice.progress.current, max: notice.progress.total } : {})}
        /> : null}
      </div>
      <div className="operation-notice-actions">
        <Link to={notice.detailsPath}>View details</Link>
        {notice.state !== 'running' ? <Button size="sm" variant="ghost" onClick={() => operations.dismiss(notice.id)}>Dismiss</Button> : null}
      </div>
    </div>)}
  </aside>;
}
