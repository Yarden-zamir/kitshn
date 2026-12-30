// How the Worker tests share processes (test.mjs). To start one costs more than most files need for their tests.
const MOST_FILES = 8;
/** A large file takes long by itself, so it gets few others, and no part of the checks waits for one long group. */
const MOST_BYTES = 80_000;

export interface TestFile {
  readonly file: string;
  readonly projectName: string;
  readonly size: number;
}
interface Report {
  readonly testResults: readonly { readonly name: string; readonly assertionResults: readonly unknown[] }[];
  readonly numFailedTests: number;
  readonly numTotalTests: number;
}
type Run = (
  files: readonly TestFile[],
) => Promise<{ readonly passed: boolean; readonly report: Report | null }>;
interface Sum {
  ok: boolean;
  files: number;
  tests: number;
}

/** Files of one project, in their order, up to both limits. Each has a file. */
export function groups(files: readonly TestFile[]): TestFile[][] {
  const open = new Map<string, TestFile[]>();
  const all: TestFile[][] = [];
  for (const file of files) {
    let group = open.get(file.projectName);
    if (!group || group.length === MOST_FILES || sizeOf(group) + file.size > MOST_BYTES) {
      open.set(file.projectName, (group = []));
      all.push(group);
    }
    group.push(file);
  }
  return all;
}
const sizeOf = (group: readonly TestFile[]) => group.reduce((sum, { size }) => sum + size, 0);

/**
 * Runs a group and answers how many of its files and tests ran, and whether all is well. A shared process can lose the
 * Worker of a file while it starts, so a file without a result runs again alone, and there it counts. `run` starts one
 * process with these files: whether it ended well, and what Vitest reported (null: nothing).
 */
export async function runGroup(group: readonly TestFile[], run: Run): Promise<Sum> {
  const { passed, report } = await run(group);
  const ran = ({ file }: TestFile) =>
    report?.testResults.some(({ name, assertionResults }) => name === file && assertionResults.length > 0);
  const failed = (report?.numFailedTests ?? 0) > 0;
  // Without a failed test, nobody knows which file stopped the process, so each of them runs again.
  const again = passed || failed ? group.filter((file) => !ran(file)) : group;
  const sum: Sum = {
    ok: passed || !failed,
    files: group.length - again.length,
    tests: again.length < group.length ? report!.numTotalTests : 0,
  };
  if (group.length === 1) return { ...sum, ok: passed && again.length === 0 };
  for (const each of again) {
    console.error("Its group did not run it, so it runs alone:", each.file);
    const alone = await runGroup([each], run);
    sum.ok &&= alone.ok;
    sum.files += alone.files;
    sum.tests += alone.tests;
  }
  return sum;
}
