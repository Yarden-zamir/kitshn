/** The first call does the work at once. Those that follow within `ms` do it once more, together, when that time is over. */
export function joined(work: () => void, ms: number) {
  let open: ReturnType<typeof setTimeout> | undefined;
  let again = false;
  const start = () => {
    again = false;
    open = setTimeout(() => {
      open = undefined;
      if (again) run();
    }, ms);
    work();
  };
  const run = () => {
    if (open === undefined) start();
    else again = true;
  };
  return {
    run,
    /** Never waits. It is newer than all that waited, so they need no work of their own. */
    now() {
      clearTimeout(open);
      start();
    },
    cancel() {
      clearTimeout(open);
      open = undefined;
      again = false;
    },
  };
}
