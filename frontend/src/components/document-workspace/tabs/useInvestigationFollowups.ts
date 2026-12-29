import { useEffect, useRef, useState } from 'react';
import { api } from '../../../lib/api';

export interface FollowupTurn {
  question: string;
  answer: string;
}

interface FollowupJob {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  answer: string | null;
  error: string | null;
}

interface PendingFollowup {
  id: string;
  question: string;
}

const HISTORY_LIMIT = 24_000;

function boundedHistory(turns: FollowupTurn[]): FollowupTurn[] {
  const recent = turns.slice(-5);
  while (recent.length > 1
    && recent.reduce((total, turn) => total + turn.question.length + turn.answer.length, 0) > HISTORY_LIMIT) {
    recent.shift();
  }
  return recent;
}

export function useInvestigationFollowups(jobId: string | null, onAccessProblem: () => void) {
  const [turns, setTurns] = useState<FollowupTurn[]>([]);
  const [pending, setPending] = useState<PendingFollowup | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const sendingRef = useRef(false);
  const accessProblem = useRef(onAccessProblem);
  accessProblem.current = onAccessProblem;

  useEffect(() => {
    generation.current += 1;
    sendingRef.current = false;
    setTurns([]);
    setPending(null);
    setSending(false);
    setError(null);
    return () => { generation.current += 1; };
  }, [jobId]);

  useEffect(() => {
    if (!jobId || !pending) return;
    const controller = new AbortController();
    let active = true;
    let timer: number | undefined;
    let failures = 0;
    const poll = async () => {
      try {
        const result = await api.get<FollowupJob>(
          `/api/investigations/${encodeURIComponent(jobId)}/follow-ups/${encodeURIComponent(pending.id)}`,
          controller.signal,
        );
        if (!active) return;
        failures = 0;
        setError(null);
        if (result.status === 'completed') {
          const answer = result.answer;
          if (!answer) {
            setError('The follow-up completed without an answer. Please try again.');
          } else {
            setTurns((current) => [...current, { question: pending.question, answer }]);
          }
          setPending(null);
        } else if (result.status === 'failed') {
          setError(result.error || 'The follow-up failed. Please try again.');
          setPending(null);
        } else {
          timer = window.setTimeout(() => void poll(), 2000);
        }
      } catch (reason) {
        if (!active || controller.signal.aborted) return;
        const status = reason && typeof reason === 'object' && 'status' in reason ? reason.status : undefined;
        if (status === 403 || status === 404) {
          setTurns([]);
          setPending(null);
          setError('The follow-up expired or a source became unavailable. The original report is being rechecked.');
          accessProblem.current();
          return;
        }
        setError('Could not refresh the follow-up. Retrying automatically.');
        timer = window.setTimeout(() => void poll(), Math.min(2000 * 2 ** Math.min(failures, 4), 30_000));
        failures += 1;
      }
    };
    timer = window.setTimeout(() => void poll(), 2000);
    return () => {
      active = false;
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [jobId, pending]);

  async function send(question: string, original: FollowupTurn): Promise<boolean> {
    if (!jobId || sendingRef.current || pending) return false;
    const request = generation.current;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    try {
      const result = await api.post<FollowupJob>(
        `/api/investigations/${encodeURIComponent(jobId)}/follow-ups`,
        { question, history: boundedHistory([original, ...turns]), provider_consent: true },
      );
      if (request !== generation.current) return false;
      if (result.status === 'failed') {
        setError(result.error || 'The follow-up failed. Please try again.');
        return false;
      }
      if (result.status === 'completed') {
        const answer = result.answer;
        if (!answer) {
          setError('The follow-up completed without an answer. Please try again.');
          return false;
        }
        setTurns((current) => [...current, { question, answer }]);
      } else {
        setPending({ id: result.id, question });
      }
      return true;
    } catch (reason) {
      if (request === generation.current) {
        const status = reason && typeof reason === 'object' && 'status' in reason ? reason.status : undefined;
        if (status === 403 || status === 404) accessProblem.current();
        setError(reason instanceof Error ? reason.message : 'Could not start the follow-up.');
      }
      return false;
    } finally {
      if (request === generation.current) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  }

  return { turns, pending, sending, error, send };
}
