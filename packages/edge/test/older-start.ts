// A database that starts as one before 3.0 did, for the tests of what goes with the older way.
import { onTestFinished } from "vitest";
import { olderKitshn } from "../src/v3/db/schema.ts";

export function startsOlder(): void {
  olderKitshn.starts = true;
  onTestFinished(() => void (olderKitshn.starts = false));
}
