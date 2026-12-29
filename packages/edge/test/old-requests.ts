import { afterEach, beforeEach } from "vitest";
import { oldRequests } from "../src/v3/kernel/old-requests.ts";

// With combined approvals on, nothing asks in the old way except what `kernel/old-requests.ts` names.
const seen: string[] = [];
oldRequests.unnamed = (what) => void seen.push("An old request that no case names: " + what);
beforeEach(() => void seen.splice(0));
afterEach(() => {
  const all = [...new Set(seen.splice(0))];
  if (all.length > 0) throw new Error(all.join("\n"));
});
