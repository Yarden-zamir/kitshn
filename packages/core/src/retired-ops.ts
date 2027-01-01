// The operations that left kitshn, and what to do in place of each. The Worker answers a call with it, and the command
// line says it too. retired-ops.test.ts compares it with every operation of the last build before 3.0.
const PUBLISH = "Update kitshn, then run: kitshn publish <file or folder> --to <card>";
const WORKER = "Update kitshn on this computer, then deploy again.";
export const PROXIES =
  "kitshn has no proxies any more. Give the key to the app as a secret, or make an http Action that calls the API.";

/** The first word of operations that all left. No plugin takes one of these names (`RECIPE_RESERVED_NAMES`). */
export const RETIRED_KINDS: ReadonlyMap<string, string> = new Map([
  [
    "identity",
    "Every kitshn has the approvals of 3.0 from its first start, so there is nothing to turn on or to wait for.",
  ],
  ["accounts", "kitshn keeps no accounts any more. Sign in and out on the machine itself."],
  ["proxy", PROXIES],
  [
    "service",
    "Apps without Docker are gone since 3.0. Health and the card name the command that stops this one.",
  ],
  ["routes", "Point your own nginx or Caddy at the port of the app."],
  ["clipboard", "Use kitshn send or kitshn cp for a file, and kitshn vault for a secret."],
]);
/** Each other operation that left. */
export const RETIRED: ReadonlyMap<string, string> = new Map([
  [
    "ask.answer",
    "Answer a request on its page, at its askUrl. To take access back, remove its shares one by one with wire.delete.",
  ],
  ["files.publish", PUBLISH],
  ["files.drop_offline", "Run kitshn send once the machine is connected."],
  ["compose.deploy", WORKER],
  ["deploy.job_status", "Use jobs.get and jobs.output."],
  ["cf-app.storage", WORKER],
  ["cf-app.assets_session", WORKER],
  ["state.file_destination", PUBLISH],
  [
    "place.set_ingress",
    'A new app on this machine gets an address like anywhere else. For the local network only, publish a port in the Compose file and name it with hostAccess: ["ports"].',
  ],
  ["infrastructure", "Use domains.* and storage.*."],
]);

/** What somebody reads who calls an operation that is gone, or null. */
export function retiredOp(name: string): string | null {
  const says = RETIRED.get(name) ?? (name.includes(".") ? RETIRED_KINDS.get(name.split(".")[0]!) : undefined);
  return says === undefined ? null : `${name} is gone. ${says}`;
}
