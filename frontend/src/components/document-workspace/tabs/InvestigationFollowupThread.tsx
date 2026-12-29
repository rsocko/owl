import { useMemo, useState, type FormEvent } from 'react';
import {
  AssistantRuntimeProvider,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type ThreadMessageLike,
} from '@assistant-ui/react';
import { Button } from '../../ui';
import type { FollowupTurn } from './useInvestigationFollowups';

const MAX_QUESTION_LENGTH = 2000;

interface Followups {
  turns: FollowupTurn[];
  pending: { id: string; question: string } | null;
  sending: boolean;
  error: string | null;
  send: (question: string, original: FollowupTurn) => Promise<boolean>;
}

export default function InvestigationFollowupThread({
  followups,
  original,
  busy,
}: {
  followups: Followups;
  original: FollowupTurn;
  busy: boolean;
}) {
  const [question, setQuestion] = useState('');
  const [consent, setConsent] = useState(false);
  const messages = useMemo(() => followups.turns.flatMap((turn, index) => [
    { id: `question-${index}`, role: 'user' as const, content: turn.question },
    { id: `answer-${index}`, role: 'assistant' as const, content: turn.answer },
  ]), [followups.turns]);
  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage: (message: ThreadMessageLike): ThreadMessageLike => message,
    isRunning: followups.sending || Boolean(followups.pending),
    isSendDisabled: busy || !consent,
    onNew: async (message) => {
      const text = message.content.length === 1 && message.content[0]?.type === 'text'
        ? message.content[0].text.trim() : '';
      if (!consent || busy || !text || text.length > MAX_QUESTION_LENGTH) return;
      if (await followups.send(text, original)) setQuestion('');
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = question.trim();
    if (!consent || busy || !text || text.length > MAX_QUESTION_LENGTH) return;
    runtime.thread.append(text);
  }

  return (
    <section className="document-investigation-followups" aria-labelledby="document-investigation-followups-heading">
      <h4 id="document-investigation-followups-heading">Follow-up questions</h4>
      <p>Follow-ups use the same sources. Up to five recent exchanges (24,000 characters total) and the approved OCR are sent to the configured AI provider. To include different documents, start a new investigation.</p>
      <p>This discussion is only visible during this visit and cannot yet be saved with the report. Follow-up answers remain in server memory for up to 24 hours or until restart; the original report follows the 30-day pilot retention above.</p>
      {!original.question ? <p>The original question is unavailable after reopening; follow-ups will use the report instead.</p> : null}
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Root>
          <ThreadPrimitive.Messages>
            {({ message }) => (
              <MessagePrimitive.Root className="document-investigation-followup-turn">
                <strong>{message.role === 'user' ? 'Your question' : 'Answer'}</strong>
                {message.content.map((part, index) => part.type === 'text'
                  ? <p key={index} className={message.role === 'assistant' ? 'document-investigation-answer' : undefined}>{part.text}</p>
                  : null)}
              </MessagePrimitive.Root>
            )}
          </ThreadPrimitive.Messages>
        </ThreadPrimitive.Root>
      </AssistantRuntimeProvider>
      {followups.pending ? <p role="status">Preparing an answer to “{followups.pending.question}”…</p> : null}
      {followups.error ? <p role="alert" className="document-investigation-error">{followups.error}</p> : null}
      <form onSubmit={submit}>
        <label className="document-investigation-question">
          Ask a follow-up
          <textarea value={question} rows={3} maxLength={MAX_QUESTION_LENGTH}
            disabled={busy} onChange={(event) => setQuestion(event.target.value)} />
        </label>
        <label className="document-investigation-followup-consent">
          <input type="checkbox" checked={consent} disabled={busy}
            onChange={(event) => setConsent(event.target.checked)} />
          I agree to send follow-up questions, recent conversation and the same approved documents for this visit.
        </label>
        <Button type="submit" variant="primary"
          disabled={busy || !consent || !question.trim()}>
          {followups.sending ? 'Submitting…' : 'Send follow-up'}
        </Button>
      </form>
    </section>
  );
}
