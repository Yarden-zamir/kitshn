import { sameForDeploys } from "./same-people.ts";

// 1 to 400 passed on 27 Dec 2026. These are quick enough for each run, and the second row went wrong at some time.
sameForDeploys([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
sameForDeploys([27, 50, 59, 63, 147, 180, 199, 310, 320, 371]);
