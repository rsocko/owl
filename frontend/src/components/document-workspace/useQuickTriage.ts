import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, endpoints } from '../../lib/api';
import { actionAnswers, type QuickTriageAnswer } from '../../lib/quickTriage';

type Draft = { answers: QuickTriageAnswer[]; touched_answers: QuickTriageAnswer[]; note: string };
type Status = 'loading' | 'ready' | 'saving' | 'error' | 'conflict';
type Session = {
  id: number;
  active: boolean;
  running: boolean;
  loaded: boolean;
  revision: number;
  saved: Draft;
  desired: Draft;
  uncertain: { sent: Draft; revision: number } | null;
  status: Status;
  error: string;
};

const emptyDraft = (): Draft => ({ answers: [], touched_answers: [], note: '' });
const sameDraft = (a: Draft, b: Draft) => JSON.stringify(a) === JSON.stringify(b);
const message = (error: unknown) => error instanceof Error ? error.message : 'Quick triage could not be saved.';

function pendingSuggestions(draft: Draft, suggestions: QuickTriageAnswer[]): QuickTriageAnswer[] {
  return suggestions.filter((answer) => !draft.answers.includes(answer)
    && !draft.touched_answers.includes(answer)
    && !(draft.answers.includes('nothing') && actionAnswers.includes(answer)));
}

export default function useQuickTriage(documentId: number | null, suggestions: QuickTriageAnswer[] = []) {
  const sessionRef = useRef<Session | null>(null);
  const suggestionsRef = useRef(suggestions);
  suggestionsRef.current = suggestions;
  const [reload, setReload] = useState(0);
  const [state, setState] = useState<{ id: number | null; draft: Draft; status: Status; error: string; loaded: boolean; unsaved: boolean }>({
    id: documentId, draft: emptyDraft(), status: 'loading', error: '', loaded: false, unsaved: false,
  });
  const publish = useCallback((session: Session) => {
    if (!session.active || sessionRef.current !== session) return;
    setState({
      id: session.id, draft: session.desired, status: session.status, error: session.error,
      loaded: session.loaded,
      unsaved: session.loaded && (session.running || Boolean(session.uncertain) || session.status === 'conflict' || !sameDraft(session.saved, session.desired)),
    });
  }, []);

  const flush = useCallback(async (session: Session) => {
    if (!session.active || session.running || !session.loaded || session.uncertain || session.status === 'conflict') return;
    session.running = true;
    while (session.active && !sameDraft(session.saved, session.desired)) {
      const sent = session.desired;
      session.status = 'saving';
      session.error = '';
      publish(session);
      try {
        const result = await endpoints.intake.saveQuickTriage(session.id, {
          ...sent, expected_revision: session.revision,
        });
        session.revision = result.revision;
        session.saved = sent;
      } catch (error) {
        session.status = error instanceof ApiError && error.status === 409 ? 'conflict' : 'error';
        session.uncertain = session.status === 'error' ? { sent, revision: session.revision } : null;
        session.error = message(error);
        session.running = false;
        publish(session);
        return;
      }
    }
    session.running = false;
    session.status = 'ready';
    publish(session);
  }, [publish]);

  useEffect(() => {
    if (documentId == null) {
      sessionRef.current = null;
      return;
    }
    const session: Session = {
      id: documentId, active: true, running: false, loaded: false, revision: 0,
      saved: emptyDraft(), desired: emptyDraft(), uncertain: null, status: 'loading', error: '',
    };
    const controller = new AbortController();
    sessionRef.current = session;
    publish(session);
    void endpoints.intake.quickTriage(documentId, controller.signal).then((result) => {
      if (!session.active) return;
      session.saved = { answers: result.answers, touched_answers: result.touched_answers ?? [], note: result.note };
      session.desired = session.saved;
      session.revision = result.revision;
      session.loaded = true;
      session.status = 'ready';
      publish(session);
    }).catch((error: unknown) => {
      if (!session.active) return;
      session.status = 'error';
      session.error = message(error);
      publish(session);
    });
    return () => { session.active = false; controller.abort(); };
  }, [documentId, publish, reload]);

  const change = useCallback((update: (draft: Draft) => Draft) => {
    const session = sessionRef.current;
    if (!session?.loaded) return;
    session.desired = update(session.desired);
    publish(session);
    void flush(session);
  }, [flush, publish]);
  const retry = useCallback(async () => {
    const session = sessionRef.current;
    if (!session?.loaded) { setReload((value) => value + 1); return; }
    if (!session.uncertain || session.running) return;
    session.running = true;
    session.status = 'saving';
    session.error = '';
    publish(session);
    try {
      const current = await endpoints.intake.quickTriage(session.id);
      if (!session.active) return;
      const remote = { answers: current.answers, touched_answers: current.touched_answers ?? [], note: current.note };
      if (current.revision === session.uncertain.revision && sameDraft(remote, session.saved)) {
        session.revision = current.revision;
      } else if (current.revision === session.uncertain.revision + 1 && sameDraft(remote, session.uncertain.sent)) {
        session.revision = current.revision;
        session.saved = remote;
      } else {
        session.status = 'conflict';
        session.error = 'Quick triage changed elsewhere. Reload the saved answers before continuing.';
        session.uncertain = null;
        session.running = false;
        publish(session);
        return;
      }
      session.uncertain = null;
      session.status = 'ready';
      session.running = false;
      publish(session);
      void flush(session);
    } catch (error) {
      session.status = 'error';
      session.error = message(error);
      session.running = false;
      publish(session);
    }
  }, [flush, publish]);
  const reloadSaved = useCallback(() => setReload((value) => value + 1), []);

  const displayed = state.id === documentId ? state : {
    draft: emptyDraft(), status: 'loading' as const, error: '', loaded: false, unsaved: false,
  };
  const suggested = displayed.loaded ? pendingSuggestions(displayed.draft, suggestions) : [];
  return {
    ...displayed,
    draft: { ...displayed.draft, answers: [...displayed.draft.answers, ...suggested] },
    suggested,
    changeAnswers: (changeAnswers: (answers: QuickTriageAnswer[]) => QuickTriageAnswer[]) => change((draft) => {
      const before = [...draft.answers, ...pendingSuggestions(draft, suggestionsRef.current)];
      const after = changeAnswers(before);
      const changed = [...new Set([...before, ...after])].filter((answer) => before.includes(answer) !== after.includes(answer));
      const answers = draft.answers.filter((answer) => !changed.includes(answer) || after.includes(answer));
      for (const answer of changed) if (after.includes(answer) && !answers.includes(answer)) answers.push(answer);
      return { ...draft, answers, touched_answers: [...new Set([...draft.touched_answers, ...changed])] };
    }),
    acceptSuggested: () => change((draft) => {
      const accepted = pendingSuggestions(draft, suggestionsRef.current);
      return {
        ...draft,
        answers: [...draft.answers, ...accepted],
        touched_answers: [...new Set([...draft.touched_answers, ...accepted])],
      };
    }),
    changeNote: (note: string) => change((draft) => ({ ...draft, note })),
    retry, reloadSaved,
  };
}
