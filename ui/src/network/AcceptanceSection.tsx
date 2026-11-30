import { useEffect, useState } from 'react';
import { acceptRequest, clock, rejectRequest, requestReviews, verifyRequest } from '../api.ts';
import { Markdown } from '../markdown.tsx';
import type { Request, RequestReview } from '../types.ts';
import { acceptanceActions, criterionOutcome, requestStageLabel, reviewVerdict } from './acceptance.ts';

export function AcceptanceSection({ request, onError }: { request: Request; onError: (e: string) => void }) {
  const [reviews, setReviews] = useState<RequestReview[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [sendingBack, setSendingBack] = useState(false);
  // The store replaces Requests on request.updated events, including completed reviews and verdicts.
  useEffect(() => {
    let live = true;
    setLoading(true); setLoadError('');
    requestReviews(request.id).then(value => { if (live) setReviews(value); })
      .catch(e => { if (live) setLoadError(e.message); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [request]);
  const actions = acceptanceActions(request);
  const latest = reviews.at(-1);
  const act = async (action: () => Promise<Request>) => {
    setBusy(true);
    try { await action(); setFeedback(''); setSendingBack(false); }
    catch (e: any) { onError(e.message); }
    finally { setBusy(false); }
  };
  const review = (r: RequestReview) => <>
    <div className="muted">{reviewVerdict(r.verdict)} · <time dateTime={r.createdAt}>{clock(r.createdAt)}</time></div>
    {r.decidedAt && <div className="muted">Decided <time dateTime={r.decidedAt}>{clock(r.decidedAt)}</time></div>}
    {r.feedback && <div className="acceptance-feedback">Feedback: {r.feedback}</div>}
    <ul className="acceptance-criteria">{r.criteria.map((c, i) => <li key={`${c.id}-${i}`}>
      <strong>{c.id} · {criterionOutcome(c.pass)}</strong>
      <div>{c.text}</div>
      {c.evidence && <Markdown text={c.evidence} />}
      {c.needs && <div className="muted">Needs: {c.needs}</div>}
    </li>)}</ul>
    {r.report && <Markdown text={r.report} />}
  </>;
  return <section className="request-acceptance" aria-label="Acceptance" aria-busy={busy || loading}>
    <div className="lane-charter-head"><strong>Acceptance</strong><span className="muted">{requestStageLabel(request.stage) ?? 'Open'}</span></div>
    {actions.verify && <button disabled={busy || actions.verifying} onClick={() => void act(() => verifyRequest(request.id))}>{actions.verifying ? 'Verifying…' : 'Verify'}</button>}
    {actions.decide && <>
      <div className="acceptance-actions">
        <button className="primary" disabled={busy || loading || !!loadError} onClick={() => void act(() => acceptRequest(request.id))}>Accept</button>
        <button disabled={busy} aria-expanded={sendingBack} onClick={() => setSendingBack(x => !x)}>Send back</button>
      </div>
      {sendingBack && <form onSubmit={e => { e.preventDefault(); if (feedback.trim() && !busy) void act(() => rejectRequest(request.id, feedback.trim())); }}>
        <label>Feedback (required)<textarea rows={3} required value={feedback} onChange={e => setFeedback(e.target.value)} /></label>
        <button disabled={busy || !feedback.trim()} type="submit">Send back with feedback</button>
      </form>}
    </>}
    {loading && <div className="muted" role="status">Loading reviews…</div>}
    {loadError && <div role="alert">Could not load reviews: {loadError}</div>}
    {latest ? <div className="acceptance-review"><strong>Round {latest.round}</strong>{review(latest)}</div>
      : !loading && !loadError && <div className="muted">No reviews yet.</div>}
    {reviews.slice(0, -1).reverse().map(r => <details key={r.id} className="acceptance-review">
      <summary>Round {r.round} · {reviewVerdict(r.verdict)} · {clock(r.decidedAt ?? r.createdAt)}</summary>
      {review(r)}
    </details>)}
  </section>;
}
