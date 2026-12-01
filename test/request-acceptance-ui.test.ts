import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { acceptanceActions, criterionOutcome, requestStageLabel, reviewVerdict } from '../ui/src/network/acceptance.ts';
import type { Request } from '../src/shared/types.ts';

const request = { status: 'open', stage: 'open', objective: 'Deliver the result', brief: '', doneWhen: [] } satisfies Pick<Request, 'status' | 'stage' | 'objective' | 'brief' | 'doneWhen'>;

test('verification is offered for chartered open/ready Requests and disabled while verifying', () => {
  for (const stage of [null, 'open', 'ready', 'verifying'] as const) {
    assert.deepEqual(acceptanceActions({ ...request, stage }), { verify: true, verifying: stage === 'verifying', decide: false, done: true });
  }
  assert.equal(acceptanceActions({ ...request, objective: '  ' }).verify, false);
  assert.equal(acceptanceActions({ ...request, objective: '', brief: 'Instructions' }).verify, true);
  assert.equal(acceptanceActions({ ...request, objective: '', doneWhen: ['Delivered'] }).verify, true);
});

test('only open Requests awaiting acceptance offer verdict actions', () => {
  for (const stage of ['awaiting', 'accepted', 'rework'] as const) {
    assert.deepEqual(acceptanceActions({ ...request, stage }), { verify: false, verifying: false, decide: stage === 'awaiting', done: stage !== 'accepted' });
  }
  for (const stage of ['open', 'ready', 'awaiting', 'accepted', null] as const) {
    const actions = acceptanceActions({ ...request, stage, status: 'closed' });
    assert.equal(actions.verify, false);
    assert.equal(actions.decide, false);
    assert.equal(actions.done, false);
  }
});

test('review outcomes and verdicts distinguish human checks, failure and pending decisions', () => {
  assert.equal(criterionOutcome(true), 'Pass');
  assert.equal(criterionOutcome(false), 'Fail');
  assert.equal(criterionOutcome('blocked'), 'Needs a person');
  assert.equal(reviewVerdict(null), 'Pending');
  assert.equal(reviewVerdict('accepted'), 'Accepted');
  assert.equal(reviewVerdict('rejected'), 'Sent back');
  assert.equal(reviewVerdict('closed_unverified'), 'Closed unverified');
  assert.equal(requestStageLabel(null), null);
  assert.equal(requestStageLabel('open'), null);
  assert.equal(requestStageLabel('awaiting'), 'Awaiting acceptance');
});
