// What kitshn answers to each op of a line that names a card, when no card has that id. `names.test.ts` fails for an op
// that a command sends and that is not here. `v3-names.test.ts` of the edge proves each answer against the real server.

const KEY = "k".repeat(43);
const noOp = (op: string) => `No op ${op}.`;
/** The words of `MissingError`, and those of the ops on a machine. */
const noCard = (_op: string, word: string) => `No card ${word}`;
const noCardHere = (_op: string, word: string) => `No card ${word}.`;

/** Each op with the rest of a valid input, and the message of its `not-found`. */
export const NAMED_OPS: Readonly<
  Record<string, readonly [input: object, message: (op: string, word: string) => string]>
> = {
  // An op of a machine exists only for a card on one.
  "compose.restart": [{}, noOp],
  "compose.rollback": [{}, noOp],
  "compose.logs": [{ tail: 200 }, noOp],
  "compose.logs_live": [{ key: KEY }, noOp],
  "service.logs": [{ lines: 200 }, noOp],
  "service.logs_live": [{ key: KEY }, noOp],
  "localhost.share": [{ hostname: "h.example.com", port: 3000 }, noOp],
  "deploy.recipe_read": [{}, () => "No stored recipe."],
  "deploy.redeploy": [{}, noCard],
  "diagnostics.read": [{}, noCard],
  "clipboard.read": [{}, noCard],
  "clipboard.write": [{ text: "x" }, noCard],
  "clipboard.clear": [{}, noCard],
  "compose.stats": [{ window: "24h" }, noCardHere],
  "place.stats": [{ window: "24h" }, noCardHere],
  "jobs.list": [{}, noCardHere],
  "jobs.get": [{ jobId: "j-1" }, noCardHere],
  "jobs.stop": [{ jobId: "j-1" }, noCardHere],
  "jobs.output": [{ jobId: "j-1", from: { out: 0, err: 0 } }, noCardHere],
  "jobs.attach": [{ jobId: "j-1", key: KEY }, noCardHere],
  "action.go": [{ params: {} }, noCardHere],
  "exec.run": [{ argv: ["ls"] }, noCardHere],
};
