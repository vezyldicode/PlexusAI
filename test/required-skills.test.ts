import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve('.plexus-task/test-runtime');
mkdirSync(root, { recursive: true });
process.env.PLEXUS_HOME = mkdtempSync(join(root, 'required-skills-'));
const { closeDb } = await import('../src/server/db.ts');
const { createSkill, getSkill, materializeSkills, requiredSkillPrompt, setSkillEnabled } = await import('../src/server/skills.ts');
const { createProject } = await import('../src/server/projects.ts');
const { createTask } = await import('../src/server/tasks.ts');
const { buildTaskParts, buildResumePrompt, buildForkPrompt } = await import('../src/server/prompts.ts');
const { CoordinatorActionSchema } = await import('../src/shared/types.ts');
const { AgentResultSchema } = await import('../src/shared/types.ts');
const { createPlannedTasks } = await import('../src/server/request-lead.ts');
const { getRole, seedRoles } = await import('../src/server/roles.ts');
after(closeDb);
seedRoles();

test('required skills are complete in every agent prompt without copying into the project', () => {
  createSkill('unslop', 'Polish interfaces', 'Apply the design constraints.');
  const skill = getSkill('unslop')!;
  const completeBody = 'a'.repeat(100_100) + '\nFULL-SKILL-END';
  writeFileSync(join(skill.path, 'SKILL.md'), completeBody, 'utf8');
  writeFileSync(join(skill.path, 'reference.md'), 'Supporting material', 'utf8');
  const p = createProject({ path: mkdtempSync(join(root, 'required-project-')), goal: 'Polish UI' });
  const task = createTask(p.id, { title: 'Polish', role: 'solo', kind: 'solo', skills: ['unslop'] });
  const used = materializeSkills(p.path, ['unslop'], task.skills);
  assert.deepEqual(used, ['unslop']);
  assert.equal(existsSync(join(p.path, '.agents', 'skills', 'unslop')), false);
  assert.equal(existsSync(join(p.path, '.claude', 'skills', 'unslop')), false);
  const role = getRole('solo');
  const cold = buildTaskParts(p, task, role, { id: 'mock', provider: 'mock' } as any, '', used);
  for (const prompt of [cold.prompt, buildResumePrompt(p, task, role, ''), buildForkPrompt(p, task, role, cold.system)]) {
    assert.match(prompt, /# REQUIRED SKILL: unslop/);
    assert.ok(prompt.includes(completeBody), 'full SKILL.md must not be truncated');
    assert.ok(prompt.includes(join(skill.path, 'reference.md')));
    assert.match(prompt, /must follow this skill/);
  }
});

test('missing and disabled skills fail rather than silently dropping a requirement', () => {
  assert.throws(() => requiredSkillPrompt(['not-installed']), /unavailable or disabled/);
  createSkill('disabled', 'Disabled', 'Do this');
  setSkillEnabled('disabled', false);
  assert.throws(() => requiredSkillPrompt(['disabled']), /unavailable or disabled/);
});

test('task-producing coordinator action schemas retain required skills', () => {
  for (const action of [
    { type: 'solo_task', title: 'Polish' },
    { type: 'add_task', title: 'Polish' },
    { type: 'continue_task', task_id: 'T1', instructions: 'Polish' },
  ]) assert.deepEqual((CoordinatorActionSchema.parse({ ...action, skills: ['unslop'] }) as { skills?: string[] }).skills, ['unslop']);
});

test('planned work retains the planning task required skills without changing parent semantics', () => {
  const p = createProject({ path: mkdtempSync(join(root, 'required-plan-')), goal: 'Polish UI' });
  const plan = createTask(p.id, { title: 'Plan', role: 'planner', kind: 'plan', skills: ['unslop'] });
  const items = AgentResultSchema.parse({ tasks: [{ title: 'Implement spacing', description: 'Polish layout' }] }).tasks!;
  const [task] = createPlannedTasks(p, plan, items);
  assert.deepEqual(task.skills, ['unslop']);
  assert.equal(task.parentId, null);
});
