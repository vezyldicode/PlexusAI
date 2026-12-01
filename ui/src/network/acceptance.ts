import type { Request, RequestReview, RequestStage } from '../types.ts';

export const requestStageLabel = (stage: RequestStage): string | null =>
  stage && stage !== 'open' ? ({ ready: 'Ready', verifying: 'Verifying', awaiting: 'Awaiting acceptance', rework: 'Rework', accepted: 'Accepted' })[stage] : null;

export type StageDot = 'open' | 'ready' | 'verifying' | 'awaiting' | 'rework' | 'accepted' | 'closed';

/** The status dot before a Request title: one color per stage, its name for the tooltip. */
export function requestStageDot(request: Pick<Request, 'stage' | 'status'> | undefined): { key: StageDot; label: string } {
  const stage = request?.stage;
  if (stage === 'accepted') return { key: 'accepted', label: 'Accepted' };
  if (request?.status === 'closed') return { key: 'closed', label: 'Closed' };
  if (!stage || stage === 'open') return { key: 'open', label: 'In progress' };
  return { key: stage, label: requestStageLabel(stage)! };
}

export function acceptanceActions(request: Pick<Request, 'stage' | 'status' | 'objective' | 'brief' | 'doneWhen'>) {
  const open = request.status === 'open';
  const charter = !!(request.objective.trim() || request.brief.trim() || request.doneWhen.length);
  return {
    verify: open && charter && (!request.stage || ['open', 'ready', 'verifying'].includes(request.stage)),
    verifying: request.stage === 'verifying',
    decide: open && request.stage === 'awaiting',
    done: open && request.stage !== 'accepted',
  };
}

export const criterionOutcome = (pass: RequestReview['criteria'][number]['pass']) =>
  pass === true ? 'Pass' : pass === false ? 'Fail' : 'Needs a person';

export const reviewVerdict = (verdict: RequestReview['verdict']) =>
  verdict === null ? 'Pending' : ({ accepted: 'Accepted', rejected: 'Sent back', closed_unverified: 'Closed unverified' })[verdict];
