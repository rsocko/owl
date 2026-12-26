import { Link, useParams, useSearchParams } from 'react-router-dom';
import { correspondentTarget } from '../lib/routeTargets';
import '../styles/correspondents.css';

export default function CorrespondentWorkflowUnavailable({ workflow }: { workflow: 'relationships' | 'schedule' }) {
  const { correspondentId } = useParams();
  const [params] = useSearchParams();
  const relationships = workflow === 'relationships';
  const seriesId = relationships ? null : params.get('series');
  return <div className="correspondents-page">
    <header className="correspondents-header">
      <div>
        <h1>{relationships ? 'Tyrion relationships' : 'Schedule policy'}</h1>
        <p>{relationships
          ? 'Relationship review is not yet available here. Open a correspondent to see its existing Tyrion relationships.'
          : params.has('missingSeries')
            ? 'The series linked to this schedule could not be found. Repairing a missing series link is not yet available here.'
            : 'Full schedule policy editing is not yet available here.'}</p>
      </div>
    </header>
    <div className="correspondents-links">
      {seriesId ? <Link to={`/coverage/series/${encodeURIComponent(seriesId)}/settings`}>Back to series settings</Link> : null}
      <Link to={correspondentTarget(correspondentId)}>{correspondentId ? 'Back to correspondent' : 'Browse correspondents'}</Link>
    </div>
  </div>;
}
