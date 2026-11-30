import type { Request, RequestReview, RequestStage } from '../types.ts';

export const requestStageLabel = (stage: RequestStage): string | null =>
  stage && stage !== 'open' ? ({ ready: 'Ready', verifying: 'Verifying', awaiting: 'Awaiting acceptance', rework: 'Rework', accepted: 'Accepted' })[stage] : null;

export function acceptanceActions(request: Pick<Request, 'stage' | 'status' | 'objective' | 'brief' | 'doneWhen'>) {
  const open = request.status === 'open';
  const charter = !!(request.objective.trim() || request.brief.trim() || request.doneWhen.length);
  return {
    verify: open && charter && (!request.stage || ['open', 'ready', 'verifying'].includes(request.stage)),
    verifying: request.stage === 'verifying',
    decide: open && request.stage === 'awaiting',
  };
}

export const criterionOutcome = (pass: RequestReview['criteria'][number]['pass']) =>
  pass === true ? 'Pass' : pass === false ? 'Fail' : 'Needs a person';

export const reviewVerdict = (verdict: RequestReview['verdict']) =>
  verdict === null ? 'Pending' : ({ accepted: 'Accepted', rejected: 'Sent back', closed_unverified: 'Closed unverified' })[verdict];
