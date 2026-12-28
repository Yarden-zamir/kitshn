// What the page of a new app says, whoever approves it: one person, who can still change its Room, its shares and its
// machine there, or several, who read exactly one choice. The page and the Worker call this with the choice of the
// moment, so both say the same. No `effect` here, because the page imports it.
import { Said, said, type AskNames } from "./ask-inputs.ts";
import { line, type AskLine } from "./ask.ts";
import type { Level, MemberId } from "./model.ts";

/** One share of a new app or of a new preview. */
export interface NewAppWire {
  readonly whoKind: "everyone" | "member" | "email" | "machine" | "repo";
  readonly label: Said | string;
  readonly level: Level;
  readonly ops: readonly string[] | null;
  readonly needsPasskey: boolean;
  /** Who has to approve each call, by name. */
  readonly asksName: Said | string | null;
  readonly expiresIn: string | null;
}
const WHO: Record<NewAppWire["whoKind"], (label: Said | string) => Said> = {
  everyone: () => said`Anyone, also without a login,`,
  member: (label) => said`The person or group ${label}`,
  email: (label) => said`The person ${label}`,
  machine: (label) => said`The machine ${label}`,
  repo: (label) => said`The workflows of ${label}`,
};
const MAY: Record<Level, Said> = { view: said`open`, use: said`use`, control: said`control` };
export const wireText = (wire: NewAppWire, app: Said): Said =>
  said`${WHO[wire.whoKind](wire.label)} may ${MAY[wire.level]} ${app}${wire.ops === null ? said`` : said`, only for ${wire.ops}`}${wire.expiresIn === null ? said`` : said`, for ${wire.expiresIn}`}${wire.asksName === null ? said`` : said`, and asks ${wire.asksName} each time`}${wire.needsPasskey ? said`, with a passkey` : said``}`;

/** What each guarded Compose setting lets the app do. The setting itself stands behind it, with its value. */
const HOST_ACCESS: Readonly<Record<string, string>> = {
  devices: "Direct access to a device of the machine",
  privileged: "Full root privileges on the machine",
  bind: "Mounts a folder of the machine",
  file: "Mounts a file of the machine",
  link: "A symlink that points at a path of the machine",
  nested: "A path of the machine, mounted inside another mount",
  network_mode: "Another network than its own, such as the one of the machine",
  network: "Joins a Docker network from outside the app",
  volume: "Uses a Docker volume from outside the app",
  container_name: "A fixed container name, which other apps on the machine can collide with",
  image: "Starts from an image of another app on the machine, or takes its name",
  port: "Gets its visitors on a port of the machine that is not its own",
  labels: "Docker Compose labels that can steer other projects on the machine",
  build: "A build setting, such as extra contexts, secrets, SSH or privileges",
  cap_add: "Extra Linux capabilities",
  security_opt: "Relaxed security options (seccomp or AppArmor)",
  pid: "Shares the process namespace of the machine",
  ipc: "Shares the IPC namespace of the machine",
  userns_mode: "A changed user namespace mapping",
  sysctls: "Sets kernel parameters",
  cgroup_parent: "Chooses its own cgroup parent",
  ports: "Publishes ports on the network of the machine",
  volumes_from: "Mounts the volumes of another container",
  use_api_socket: "Access to the Docker API socket, which equals root on the machine",
  provider: "Runs a Compose provider plugin on the machine",
  post_start: "Runs a command after its container starts",
  pre_stop: "Runs a command before its container stops",
};
/** The plain words of one exact setting, such as `bind:/data/media` or `devices`. */
export function hostAccessText(setting: string): Said {
  const name = setting.split(/[.:]/, 1)[0]!;
  return Object.hasOwn(HOST_ACCESS, name)
    ? said`${Said.of([HOST_ACCESS[name]!], [])} (${setting})`
    : said`The host setting ${setting}`;
}

export interface Inherited {
  readonly id: MemberId;
  readonly level: Level;
  /** Only some operations, or each call asks somebody first. */
  readonly limited: boolean;
}
export interface NewApp {
  readonly roomId: string;
  /** Whether anyone on the internet opens what is in the Room. */
  readonly openRoom: boolean;
  /** Who gets in through the Room, with the highest level of each. */
  readonly inherited: readonly Inherited[];
  /** `open`: it reaches everyone, also through a group. `create`: nobody has this address yet. */
  readonly wires: readonly (NewAppWire & {
    readonly open: boolean;
    readonly create: unknown;
    readonly memberId: string | null;
  })[];
  readonly hostAccess: readonly string[];
  /** Whether its machine does not say that it checks Compose files. */
  readonly unguarded: boolean;
  readonly proxies: readonly string[];
  readonly env: readonly {
    readonly key: string;
    readonly kind: "secret" | "value" | "literal";
    readonly optional: boolean;
  }[];
}
const INHERITED_SHOWN = 20;

/** `opens`: what opens to the internet. `reaches`: what leaves its containers. `gets`: everything else. */
export function newAppPage(
  app: NewApp,
  names: Pick<AskNames, "card" | "room" | "member" | "spends">,
): { readonly opens: string[]; readonly reaches: string[]; readonly gets: AskLine[] } {
  const shares = app.wires.map((wire) => {
    // Two machines or people can have one name.
    const same = app.wires.filter(({ label }) => label === wire.label).length > 1;
    const label = same && wire.memberId !== null ? said`${wire.label} (${wire.memberId})` : wire.label;
    const text =
      wireText({ ...wire, label }, said`it`).text + (wire.create ? ". This makes a new Member." : ".");
    const more = wire.open && wire.whoKind !== "everyone" ? " That includes anyone without a login." : "";
    return { open: wire.open, text: text + more };
  });
  // Whom somebody who reads this may not see only counts.
  const known = app.inherited.slice(0, INHERITED_SHOWN).flatMap(({ id, level, limited }) => {
    const name = names.member(id);
    return name.text === id ? [] : [said`${name} (${said`${level}`}${limited ? said`, limited` : said``})`];
  });
  const more = app.inherited.length - known.length;
  return {
    opens: [
      ...(app.openRoom
        ? [said`Anyone on the internet can open what is in the Room ${names.room(app.roomId)}.`.text]
        : []),
      ...shares.flatMap(({ open, text }) => (open ? [text] : [])),
      ...app.proxies.flatMap((id) =>
        names.spends(id) ? [said`Anyone can already call ${names.card(id)} and spend its key.`.text] : [],
      ),
    ],
    reaches: [
      ...app.hostAccess.map((setting) => hostAccessText(setting).text),
      ...(app.unguarded
        ? ["Its machine does not confirm that it checks Compose files, so the app could use anything on it."]
        : []),
    ],
    gets: [
      ...shares.flatMap(({ open, text }) => (open ? [] : [line.decides(text)])),
      ...(app.inherited.length > 0
        ? [
            line.change(
              said`Who gets in through its Room: ${[...known, ...(more > 0 ? [said`${more} more`] : [])]}.`
                .text,
            ),
          ]
        : []),
      ...(app.proxies.length > 0
        ? [line.decides(said`Calls outside APIs through: ${app.proxies.map((id) => names.card(id))}`.text)]
        : []),
      ...(["secret", "value", "literal"] as const).flatMap((kind) => {
        const keys = app.env
          .filter((each) => each.kind === kind)
          .map(({ key, optional }) => (optional ? said`${key} (if it is set)` : said`${key}`));
        return keys.length === 0 ? [] : [line.detail(said`Gets the ${said`${kind}`}s: ${keys}`.text)];
      }),
    ],
  };
}
