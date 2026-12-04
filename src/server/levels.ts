// A task's two ratings (defaults/model-policy.md) turned into a model and an effort on one provider, with the mapping from
// Settings → Models. The axes are independent: intelligence picks the model, thoroughness the effort.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { effortKey, INTELLIGENCE, modelKey, THOROUGHNESS } from '../shared/config.ts';
import type { Intelligence, ModelInfo, Provider, Thoroughness } from '../shared/types.ts';
import { appConfig } from './config.ts';
import { findModel } from './models.ts';
import { appRoot } from './paths.ts';

/** Every effort name the CLIs know, weakest first (used to find the nearest supported one). */
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** The rating guide, put in the prompts of the agents that create tasks. */
export const modelPolicy = () => `# RATING TASKS\n${readFileSync(join(appRoot, 'defaults', 'model-policy.md'), 'utf8').trimEnd()}`;

const isIntelligence = (v: unknown): v is Intelligence => INTELLIGENCE.includes(v as Intelligence);
const isThoroughness = (v: unknown): v is Thoroughness => THOROUGHNESS.includes(v as Thoroughness);

/** Ratings as an agent wrote them; anything unknown is dropped, so the role's default applies. */
export function cleanRating(r: { intelligence?: unknown; thoroughness?: unknown; rating_reason?: unknown }): { intelligence?: Intelligence; thoroughness?: Thoroughness; ratingReason?: string } {
  const reason = typeof r.rating_reason === 'string' ? r.rating_reason.trim().slice(0, 300) : '';
  return {
    ...(isIntelligence(r.intelligence) && { intelligence: r.intelligence }),
    ...(isThoroughness(r.thoroughness) && { thoroughness: r.thoroughness }),
    ...(reason && { ratingReason: reason }),
  };
}

/** The level itself, then the higher ones, then the lower ones (nearest first). */
function byDistance(level: Intelligence): Intelligence[] {
  const i = INTELLIGENCE.indexOf(level);
  return [...INTELLIGENCE.slice(i), ...INTELLIGENCE.slice(0, i).reverse()];
}

export interface LevelPick { value: string | undefined; notes: string[] }

/** The model of an intelligence level on a provider. `models`: what the account offers (null = not known: trust the setting). */
export function modelForLevel(prov: Provider, level: Intelligence, models: ModelInfo[] | null, needsEffort = false): LevelPick {
  const key = modelKey(prov, level);
  if (!key) return { value: undefined, notes: [] };
  const want = appConfig()[key];
  if (!models?.length) return { value: want || undefined, notes: [] };
  const notes: string[] = [];
  const offered = byDistance(level).map(l => ({ level: l, id: appConfig()[modelKey(prov, l)!] })).filter(x => !x.id || findModel(models, x.id));
  let pick = !want ? { level, id: '' } : offered.find(x => x.id);
  if (!pick) return { value: undefined, notes: [`"${want}" (${level}) is not offered by this account: using the CLI's default model`] };
  if (pick.id !== want) notes.push(`"${want}" (${level}) is not offered by this account: using "${pick.id}"`);
  // A thorough task on a model without an effort setting would lose its second rating: take the next model that has one.
  const efforts = (id: string) => findModel(models, id || null)?.efforts.length ?? 1;
  if (needsEffort && !efforts(pick.id)) {
    const from = INTELLIGENCE.indexOf(pick.level);
    const up = offered.find(x => x.id && INTELLIGENCE.indexOf(x.level) > from && efforts(x.id));
    if (up) { notes.push(`"${pick.id}" has no effort setting and the task is rated thorough: using "${up.id}"`); pick = up; }
  }
  return { value: pick.id || undefined, notes };
}

/** The effort of a thoroughness level for a model, or the nearest one the model supports (the higher of two equals). */
export function effortForLevel(prov: Provider, level: Thoroughness, model: string | undefined, models: ModelInfo[] | null): LevelPick {
  const key = effortKey(prov, level);
  const want = key ? appConfig()[key].toLowerCase() : '';
  if (!want) return { value: undefined, notes: [] };
  const m = models?.length ? findModel(models, model) : null;
  if (!m || m.efforts.includes(want)) return { value: want, notes: [] };
  if (!m.efforts.length) return { value: undefined, notes: [`${m.label} has no effort setting: ${level} is ignored`] };
  const at = EFFORT_ORDER.indexOf(want);
  if (at < 0) return { value: undefined, notes: [`ignored effort "${want}": ${m.label} supports ${m.efforts.join(', ')}`] };
  const near = m.efforts.filter(e => EFFORT_ORDER.includes(e))
    .sort((a, b) => Math.abs(EFFORT_ORDER.indexOf(a) - at) - Math.abs(EFFORT_ORDER.indexOf(b) - at) || EFFORT_ORDER.indexOf(b) - EFFORT_ORDER.indexOf(a))[0];
  return near ? { value: near, notes: [`${m.label} does not support effort "${want}" (${level}): using "${near}"`] } : { value: undefined, notes: [] };
}

/** Whether two model settings name the same model on an account (an alias and its full id count as one). */
export function sameModel(models: ModelInfo[] | null, a: string | null | undefined, b: string | null | undefined): boolean {
  const id = (m: string | null | undefined) => {
    const f = models?.length ? findModel(models, m) : null;
    return (f?.resolved ?? f?.id ?? m ?? '').toLowerCase();
  };
  return id(a) === id(b);
}
