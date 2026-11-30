import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { layout, NODE_W, requestLaneWidth } from '../ui/src/network/layout.ts';
import { requestDrop } from '../ui/src/network/drop.ts';
import type { Request, Task } from '../src/shared/types.ts';

const task = (seq: number, extra: Partial<Task> = {}): Task => ({
  id: `p-T${seq}`, seq, title: `Task ${seq}`, kind: 'build', status: 'running',
  adhoc: true, parentId: null, deps: [], follows: [], laneFrom: null, ...extra,
} as Task);
const request = (seq: number, status: Request['status'] = 'open'): Request => ({ id: `r${seq}`, projectId: 'p', seq, title: `Request ${seq}`, status, stage: null, objective: '', brief: '', doneWhen: [], charterBy: null, charterAt: null, createdAt: '', updatedAt: '', closedAt: null });

test('Request drops move, clear on From chat, or do nothing on the same or pipeline lane', () => {
  assert.equal(requestDrop('r1', 'r2'), 'r2');
  assert.equal(requestDrop(null, 'r2'), 'r2');
  assert.equal(requestDrop('r1', 'r1'), undefined);
  assert.equal(requestDrop('r1', null), null);
  assert.equal(requestDrop(null, null), undefined);
  assert.equal(requestDrop('r1'), undefined);
  assert.equal(requestDrop(null), undefined);
});

test('From chat remains an empty drop destination when all chat tasks have Requests', () => {
  for (const showFinished of [true, false]) {
    const graph = layout([task(1, { requestId: 'r1' })], showFinished, [request(1)]);
    const lane = graph.lanes.find(l => l.id === 'chat')!;
    assert.equal(lane.title, 'From chat');
    assert.equal(lane.total, 0);
    assert.equal(lane.finished, false);
    assert.ok(Number.isFinite(lane.w) && lane.w > 0);
    assert.ok(Number.isFinite(lane.h) && lane.h > 0);
  }
  assert.equal(layout([], true).lanes.length, 0);
  assert.equal(layout([task(1, { adhoc: false })], true).lanes.some(l => l.id === 'chat'), false);
  assert.ok(layout([task(1, { requestId: 'r1' }), task(2, { status: 'done' })], false, [request(1)]).lanes.some(l => l.id === 'chat'),
    'a finished From chat lane remains a destination while Request tasks exist');
});

test('follows draws one edge per earlier task; reusing a conversation (laneFrom) draws none', () => {
  const tasks = [task(18), task(19, { follows: ['p-T18'] }), task(20, { laneFrom: 'p-T19' }), task(21, { follows: ['p-T18', 'p-T20', 'p-T18'] })];
  const graph = layout(tasks, true);
  const edges = graph.edges.filter(e => e.kind === 'follows');
  assert.deepEqual(edges.map(e => [e.from, e.to]), [['p-T18', 'p-T19'], ['p-T18', 'p-T21'], ['p-T20', 'p-T21']]);
  assert.ok(graph.edges.some(e => e.kind === 'assign' && e.to === 'p-T20'), 'a lane continuation without follows is a chain root');
});

test('links the chain already implies are not drawn, so no edge runs under the cards', () => {
  const tasks = [
    task(43, { requestId: 'r1' }),
    task(45, { requestId: 'r1', follows: ['p-T43'] }),
    task(46, { requestId: 'r1', follows: ['p-T43', 'p-T45'] }),
    task(47, { requestId: 'r1', follows: ['p-T43', 'p-T45', 'p-T46'], deps: ['p-T45'] }),
    task(48, { requestId: 'r1', parentId: 'p-T47', follows: ['p-T43'] }),
    task(49, { requestId: 'r1', follows: ['p-T50'] }),
    task(50, { requestId: 'r1', follows: ['p-T49'] }),
  ];
  const graph = layout(tasks, true, [request(1)]);
  assert.deepEqual(graph.edges.filter(e => e.kind !== 'assign').map(e => [e.kind, e.from, e.to]).sort(), [
    ['follows', 'p-T43', 'p-T45'], ['follows', 'p-T45', 'p-T46'], ['follows', 'p-T46', 'p-T47'],
    ['follows', 'p-T49', 'p-T50'], ['follows', 'p-T50', 'p-T49'], ['parent', 'p-T47', 'p-T48'],
  ], 'only adjacent links remain, and a cycle still terminates');
});

test('coordinator connects only to chat chain roots, including finished and independent roots', () => {
  for (const requestId of [null, 'r1']) {
    const tasks = [
      task(1, { requestId, status: 'done' }),
      task(2, { requestId, follows: ['p-T1'] }),
      task(3, { requestId, follows: ['p-T2'], laneFrom: 'p-T2' }),
      task(4, { requestId, parentId: 'p-T2' }),
      task(5, { requestId, deps: ['p-T2'] }),
      task(6, { requestId }),
    ];
    const graph = layout(tasks, true, [request(1)]);
    assert.deepEqual(graph.edges.filter(e => e.kind === 'assign').map(e => e.to), ['p-T1', 'p-T6']);
    assert.deepEqual(graph.edges.filter(e => e.kind !== 'assign').map(e => [e.kind, e.from, e.to]).sort(), [
      ['follows', 'p-T1', 'p-T2'], ['follows', 'p-T2', 'p-T3'],
      ['parent', 'p-T2', 'p-T4'], ['dep', 'p-T2', 'p-T5'],
    ].sort());
  }
});

test('hidden predecessors do not turn chat continuations into coordinator entry points', () => {
  const tasks = [
    task(1, { requestId: 'r1', status: 'done' }),
    task(2, { requestId: 'r2', follows: ['p-T1'] }),
    task(3, { requestId: 'r2' }),
  ];
  const graph = layout(tasks, true, [request(1), request(2)]);
  assert.ok(!graph.nodes.some(n => n.id === 'p-T1'));
  assert.deepEqual(graph.edges.filter(e => e.kind === 'assign').map(e => e.to), ['p-T3']);
});

test('follows skips hidden endpoints and existing parent or dependency edges', () => {
  const tasks = [
    task(18, { adhoc: false, status: 'done' }),
    task(19, { follows: ['p-T18'] }),
    task(20, { follows: ['p-T19'], deps: ['p-T19'] }),
    task(21, { follows: ['p-T19'], parentId: 'p-T19' }),
  ];
  assert.deepEqual(layout(tasks, false).edges.filter(e => e.kind === 'follows'), []);
  assert.deepEqual(layout(tasks, true).edges.filter(e => e.kind === 'follows').map(e => e.to), ['p-T19']);
});

test('Request lanes sort newest first and place follows and parent chains in columns', () => {
  const tasks = [
    task(1, { requestId: 'r1' }),
    task(2, { requestId: 'r1', follows: ['p-T1'] }),
    task(3, { requestId: 'r1', follows: ['p-T1'] }),
    task(4, { requestId: 'r1', parentId: 'p-T2' }),
    task(5, { requestId: 'r2' }),
    task(6),
  ];
  const graph = layout(tasks, true, [request(1), request(2)]);
  assert.deepEqual(graph.lanes.map(l => l.id), ['request:r2', 'request:r1', 'chat']);
  const node = (seq: number) => graph.nodes.find(n => n.task.seq === seq)!;
  assert.equal(node(2).x, node(3).x);
  assert.equal(node(2).x - node(1).x, node(4).x - node(2).x);
  assert.ok(node(3).y > node(2).y);
  assert.equal(graph.lanes[2].title, 'From chat');
});

test('closed or completed Requests collapse and hide with finished lanes', () => {
  const tasks = [task(1, { requestId: 'r1', status: 'done' }), task(2, { requestId: 'r2' }), task(3)];
  const requests = [request(1), request(2, 'closed')];
  const graph = layout(tasks, true, requests);
  assert.equal(graph.nodes.length, 1);
  assert.deepEqual(graph.lanes.slice(0, 2).map(l => [l.collapsed, l.done, l.total]), [[true, 0, 1], [true, 1, 1]]);
  assert.equal(layout(tasks, true, requests, new Map([['r1', false]])).nodes.length, 2);
  const hidden = layout(tasks, false, requests);
  assert.deepEqual(hidden.lanes.map(l => l.id), ['chat']);
  assert.equal(hidden.hiddenLanes, 2);
});

test('Request block widths fit measured titles when collapsed and task columns when expanded', () => {
  assert.equal(requestLaneWidth(true, 8, 123.4), 232);
  assert.equal(requestLaneWidth(false, 1, 1000), NODE_W);
  assert.equal(requestLaneWidth(false, 3, 10), NODE_W + 2 * 256);
  const tasks = [
    task(1, { requestId: 'r1' }),
    task(2, { requestId: 'r1', follows: ['p-T1'] }),
    task(3, { requestId: 'r1', follows: ['p-T2'] }),
    task(4, { requestId: 'r2' }),
  ];
  const requests = [request(1), { ...request(2), title: 'Sửa lỗi hiển thị' }];
  const graph = layout(tasks, true, requests);
  assert.equal(graph.lanes.find(l => l.requestId === 'r1')!.w, NODE_W + 2 * 256);
  assert.equal(graph.lanes.find(l => l.requestId === 'r2')!.w, NODE_W, 'a neighbouring chain does not widen a single-task Request');
  const collapsed = layout(tasks, true, requests, new Map([['r1', true], ['r2', true]]), title => title.includes('Sửa') ? 150 : 90);
  assert.deepEqual(collapsed.lanes.filter(l => l.requestId).map(l => [l.w, l.collapsed]), [[258, true], [198, true]]);
  assert.equal(collapsed.nodes.length, 0, 'active Requests can also collapse');
  assert.ok(collapsed.lanes[0].h < graph.lanes[0].h);
  assert.equal(layout(tasks, true, requests, new Map([['r1', false]])).nodes.length, 4, 'a second title click restores the chain');
});

test('Request stage badges reserve measured width in collapsed headers without widening task columns', () => {
  const tasks = [task(1, { requestId: 'r1' })];
  for (const [stage, label] of [['ready', 'Ready'], ['verifying', 'Verifying'], ['awaiting', 'Awaiting acceptance'], ['rework', 'Rework'], ['accepted', 'Accepted']] as const) {
    const requests = [{ ...request(1), stage }];
    const measured: string[] = [];
    const graph = layout(tasks, true, requests, new Map([['r1', true]]), text => { measured.push(text); return text === label ? 111.2 : 90.1; });
    assert.equal(graph.lanes[0].stageLabel, label);
    assert.deepEqual(measured, ['R1 Request 1', label]);
    assert.equal(graph.lanes[0].w, 91 + 108 + 112 + 20);
    assert.equal(layout(tasks, true, requests).lanes[0].w, NODE_W);
    assert.equal(layout(tasks, true, requests).lanes[0].stageLabel, label);
  }
  for (const stage of [null, 'open'] as const) {
    const lane = layout(tasks, true, [{ ...request(1), stage }], new Map([['r1', true]]), () => 90).lanes[0];
    assert.equal(lane.stageLabel, null);
    assert.equal(lane.w, 198);
  }
});
