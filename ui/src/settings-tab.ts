// Which tab the Settings dialog opens on: the one asked for, else the last one shown this session, else Pipeline (with a
// project open) or Accounts. Opening records the resolved tab, so a later plain open returns to it.
export function settingsTabMemory<T extends string>(first: (hasProject: boolean) => T) {
  let last: T | null = null;
  return {
    /** Resolve the tab for opening Settings and remember it. */
    open(requested: T | undefined, hasProject: boolean): T {
      last = requested ?? last ?? first(hasProject);
      return last;
    },
    /** The user switched tabs inside the dialog. */
    select(tab: T): T { last = tab; return tab; },
  };
}
