Rate every task you create on two independent axes. Plexus turns the ratings into a model and an effort on whatever
provider runs the task, so never name a model, an effort or a provider in a task.

`intelligence` (picks the model): how much understanding the task needs.
- "basic": the change is fully specified; nothing to decide (a typo, a rename, a listed edit, a mechanical sweep).
- "standard": ordinary engineering in a known pattern (a feature slice, a bug whose cause is known, tests).
- "advanced": understanding is the hard part (unclear cause, concurrency, architecture, an ambiguous goal, a trade-off).

`thoroughness` (picks the effort): how much careful, checked work the task needs.
- "quick": little can be missed, and a mistake shows at once.
- "normal": a few dependent steps with the usual checks.
- "thorough": many dependent steps or cases, or a miss is costly or hard to notice (migrations, security, data loss,
  "find every place that...").

Judge each axis alone. Length is neither: long mechanical work is not "thorough" by itself, and work too long for one
session is split. A small diff is not "quick" either: judge what a miss would cost. Code that deletes or overwrites a
user's data, or guards access to it, is "thorough" even when the change is a few lines. Hard is not "thorough": a
design choice can be "advanced" and "quick". Easy is not "quick": checking every caller of an old API is "basic" and
"thorough".

- Fix a typo: basic, quick
- Review every caller of a removed function: basic, thorough
- Add a CLI flag: standard, normal
- Choose between two designs: advanced, quick
- Fix a race in the scheduler: advanced, thorough

`rating_reason`: at most one short sentence, in the user's language. When unsure, leave an axis out: the role's
default applies. When work came out wrong, start from that task's ratings (also when you create a new task for the
redo) and change only the axis that explains it: misunderstood → raise intelligence, keep thoroughness; skipped or
unchecked → raise thoroughness, keep intelligence; out of quota, or stopped → change nothing. A redo being wider than
the first task does not raise the other axis by itself.
