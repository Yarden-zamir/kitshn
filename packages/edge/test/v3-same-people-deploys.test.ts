import { sameForDeploys } from "./same-people.ts";

// 1 to 400 passed on 27 Dec 2026. These are quick enough for each run, and the second row went wrong at some time.
sameForDeploys([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
sameForDeploys([27, 50, 59, 63, 147, 180, 199, 310, 320, 371]);
// Callers who often have no share of the Room: 15 and 1059 asked for the first time once. 1001 to 1080 passed too.
// Most of them are refused, before and now.
sameForDeploys([15, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1059], 0);
