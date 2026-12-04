import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
process.env.PLEXUS_HOME = mkdtempSync(join(runtime, 'db-'));
const { getDb, closeDb } = await import('../src/server/db.ts');
const { paths } = await import('../src/server/paths.ts');
const { createTask, getTask } = await import('../src/server/tasks.ts');
const { createSession, getSession } = await import('../src/server/chat.ts');
const { createRequest, listRequests } = await import('../src/server/requests.ts');

test('request migration preserves populated legacy tasks and sessions without backfilling', () => {
  const task = createTask('legacy', { title: 'Old task', role: 'implementer', kind: 'build', deps: ['prior'] });
  const session = createSession('legacy', 'Old chat');
  const version = (getDb().prepare('SELECT v FROM schema_version').get() as { v: number }).v;
  closeDb();
  // Restore the schema just before Requests, keeping earlier task and session rows.
  const legacy = new DatabaseSync(paths.db);
  legacy.exec(`ALTER TABLE tasks DROP COLUMN request_id;
    ALTER TABLE projects DROP COLUMN archived;
    ALTER TABLE projects DROP COLUMN archived_status;
    ALTER TABLE tasks DROP COLUMN follows;
    ALTER TABLE tasks DROP COLUMN intelligence;
    ALTER TABLE tasks DROP COLUMN thoroughness;
    ALTER TABLE tasks DROP COLUMN rating_reason;
    ALTER TABLE tasks DROP COLUMN requested_provider;
    ALTER TABLE tasks DROP COLUMN skills;
    ALTER TABLE tasks DROP COLUMN context;
    ALTER TABLE chat_sessions DROP COLUMN request_id;
    DROP TABLE request_reviews;
    DROP TABLE request_leads;
    DROP TABLE requests;`);
  legacy.prepare('UPDATE schema_version SET v = ?').run(13); // Last schema before Requests, independent of later migrations.
  legacy.close();
  try {
    const db = getDb();
    assert.equal((db.prepare('SELECT v FROM schema_version').get() as { v: number }).v, version);
    assert.deepEqual(getTask(task.id), task);
    assert.deepEqual(getSession(session.id), session);
    assert.equal(getTask(task.id)!.requestId, null);
    assert.deepEqual(getTask(task.id)!.follows, []);
    assert.equal(getSession(session.id)!.requestId, null);
    assert.deepEqual(listRequests('legacy'), []);
    assert.equal(createRequest('legacy', { title: 'First new request' }).id, 'legacy-R1');
    closeDb();
    assert.equal(getTask(task.id)!.title, 'Old task', 'opening the migrated database again is safe');
  } finally {
    closeDb();
  }
});
