// The page of a release (`release.deploy`): what differs from the app now stands on the first screen. Names of files,
// what stays, the commit and the checksum stand in Details.
import {
  addresses,
  canonicalJson,
  deciding,
  detail,
  said,
  type AskLine,
  type InputLine,
  type AskNames,
  type ThingFacts,
  type Said,
  type SiteArtifactFile,
} from "@kitshn/core";
import { settingsRow } from "../kernel/site-standing.ts";
import { MACHINE_VISITORS, visitorsReachKitshn, type ActiveConfig } from "@kitshn/core/active-site";
import { siteFallback, type SiteSpa } from "@kitshn/core/paths";
import { some, stays } from "./entry-shows.ts";
import { featureChanges } from "./site-shows.ts";

/** How a Site answers, besides its files and features. A machine keeps each one that a release does not name. */
export interface Serves {
  /** The page for an address without a file. null: "Not found". */
  readonly spa: string | null;
  readonly autoindex: boolean;
  readonly headers: Readonly<Record<string, string>>;
}
export const SERVES_NOTHING: Serves = { spa: null, autoindex: false, headers: {} };

/** How the Site answers after the release. `kept`: what the machine has now, or null for kitshn itself, which keeps none. */
export function servesAfter(
  { spa, autoindex, headers }: { spa?: SiteSpa; autoindex?: boolean; headers?: Serves["headers"] },
  kept: Partial<Serves> | null,
): Partial<Serves> {
  const named = spa === undefined ? undefined : (siteFallback(spa) ?? null);
  if (kept === null) return { ...SERVES_NOTHING, spa: named ?? null };
  return {
    ...kept,
    ...(named === undefined ? {} : { spa: named }),
    ...(autoindex === undefined ? {} : { autoindex }),
    ...(headers === undefined ? {} : { headers }),
  };
}

type Files = readonly SiteArtifactFile[];
export interface ReleaseView {
  readonly cardId: string;
  /** The machine that serves the Site, or null for kitshn itself. */
  readonly machine: string | null;
  readonly moves: boolean;
  /** The live Site goes from Cloudflare to its machine, with its data and these features. */
  readonly leaves?: ActiveConfig | false;
  /** The app before the release, or null for its first version. */
  readonly before: {
    /** null: kitshn does not know them, as for an imported app. */
    readonly files: Files | null;
    /** A setting that is missing is unknown. */
    readonly serves: Partial<Serves>;
  } | null;
  readonly hostnamesBefore: readonly string[];
  readonly hostnames: readonly string[];
  /** A setting that is missing stays as the machine has it. */
  readonly serves: Partial<Serves>;
  readonly manifest: {
    readonly key: string;
    readonly commit?: string;
    readonly files: Files;
    readonly active?: ActiveConfig;
    readonly autoindex?: boolean;
    readonly headers?: Readonly<Record<string, string>>;
  };
  readonly artifactDigest: string;
  /** The request also says what goes for good, so it cannot say that nothing changes. */
  readonly removes?: boolean;
}

/** The files that decide about more than one address. Only kitshn itself reads them. */
const RULES = {
  _headers: said`which headers the answers have`,
  _redirects: said`where a visitor lands`,
};
export const NAMES_SHOWN = 100;
const files = (count: number) => (count === 1 ? said`1 file` : said`${count} files`);
const without = (all: readonly string[], less: readonly string[]) =>
  all.filter((each) => !less.includes(each));

interface Part {
  readonly lines: readonly InputLine[];
  readonly same: readonly Said[];
}

function addressChanges({ cardId, hostnames, hostnamesBefore }: ReleaseView, names: AskNames): Part {
  const more = without(hostnames, hostnamesBefore);
  const less = without(hostnamesBefore, hostnames);
  const kept = without(hostnames, more);
  return {
    lines: [
      ...(more.length === 0 ? [] : addresses.lines(more, { cardId }, names)),
      ...(less.length === 0 ? [] : [deciding(said`The app no longer opens at: ${less}`)]),
    ],
    same: kept.length === 0 ? [] : [said`the address ${kept}`],
  };
}

const pageFor = (spa: string | null) => (spa === null ? said`"Not found"` : said`the page ${spa}`);
/** It takes something away, such as a header that protected the visitors. */
const opens = (each: Said): InputLine => ({ ...deciding(each), open: true });
function serveChanges({ before, serves }: ReleaseView): Part {
  const was: Partial<Serves> = before === null ? SERVES_NOTHING : before.serves;
  const lines: InputLine[] = [];
  const same: Said[] = [];
  if (serves.spa !== undefined && serves.spa !== was.spa) {
    const old = before === null || was.spa === undefined ? said`` : said` (before: ${pageFor(was.spa)})`;
    lines.push(deciding(said`An address without a file now shows ${pageFor(serves.spa)}${old}.`));
  } else if (serves.spa !== null) same.push(said`the page for an address without a file`);
  if (serves.autoindex !== undefined && serves.autoindex !== was.autoindex)
    lines.push(
      deciding(
        serves.autoindex
          ? said`Visitors can now see the list of files of a folder without a page.`
          : said`Visitors cannot see the list of files of a folder.`,
      ),
    );
  else if (serves.autoindex !== false) same.push(said`whether a folder shows the list of its files`);
  const { headers } = serves;
  if (headers === undefined) return { lines, same: [...same, said`the headers`] };
  const old = was.headers ?? {};
  for (const name of Object.keys({ ...old, ...headers }).sort()) {
    const now = headers[name];
    if (now === old[name]) same.push(said`the header ${name}`);
    else if (now === undefined)
      lines.push(opens(said`The answers no longer have the header ${name} (before: ${old[name]!}).`));
    else {
      const earlier = old[name] === undefined ? said`` : said` (before: ${old[name]})`;
      lines.push(deciding(said`Each answer now has the header ${name}: ${now}${earlier}`));
    }
  }
  if (was.headers === undefined)
    lines.push(opens(said`The answers lose each other header that a release set before.`));
  return { lines, same };
}

/** `_headers` and `_redirects`. kitshn compares their checksums, so the page cannot say what is in them. */
function ruleChanges({ machine, before, manifest }: ReleaseView): readonly InputLine[] {
  if (machine !== null) return [];
  return Object.entries(RULES).flatMap(([name, decides]) => {
    const shaOf = (all: Files | null | undefined) => all?.find(({ path }) => path === name)?.sha256;
    const now = shaOf(manifest.files);
    const old = shaOf(before?.files);
    const unknown = before !== null && before.files === null;
    if (now === old) return [];
    if (now === undefined) return [opens(said`The file ${name} goes. It decided ${decides}.`)];
    const how = unknown
      ? said`comes with this release`
      : before === null
        ? said`is in it`
        : old === undefined
          ? said`is new`
          : said`changes`;
    return [
      deciding(said`The file ${name} ${how}. It decides ${decides}. kitshn does not show its content.`),
    ];
  });
}

interface FilesPart extends Part {
  readonly names: readonly AskLine[];
  /** How many files come, change and go. null: there is nothing to compare with. */
  readonly counts: Said | null;
}
function fileChanges({ before, manifest }: ReleaseView): FilesPart {
  const paths = manifest.files.map(({ path }) => path);
  const list = (label: Said, all: readonly string[]) =>
    all.length === 0 ? [] : [detail(said`${label}: ${some(all, NAMES_SHOWN)}`)];
  if (before === null || before.files === null)
    return {
      lines: [
        deciding(
          before === null
            ? said`Publishes ${files(paths.length)}.`
            : said`Replaces all files with ${files(paths.length)}. kitshn does not know the files from before, so it cannot say which ones change.`,
        ),
      ],
      counts: null,
      same: [],
      names: list(said`Files`, paths),
    };
  const old = new Map(before.files.map((file) => [file.path, canonicalJson(file)]));
  const more = paths.filter((path) => !old.has(path));
  const changed = manifest.files
    .filter((file) => old.has(file.path) && old.get(file.path) !== canonicalJson(file))
    .map(({ path }) => path);
  const less = without([...old.keys()], paths);
  const kept = paths.length - more.length - changed.length;
  const counts = [
    ...(more.length === 0 ? [] : [said`${more.length} new`]),
    ...(changed.length === 0 ? [] : [said`${changed.length} changed`]),
    ...(less.length === 0 ? [] : [said`${less.length} gone`]),
  ];
  return {
    lines: counts.length === 0 ? [] : [deciding(said`Files: ${counts}`)],
    counts: counts.length === 0 ? null : said`${counts}`,
    same:
      kept === 0
        ? []
        : [
            counts.length === 0
              ? said`all files`
              : said`${kept} other ${kept === 1 ? said`file` : said`files`}`,
          ],
    names: [
      ...list(said`New files`, more),
      ...list(said`Changed files`, changed),
      ...list(said`Files that go`, less),
    ],
  };
}

/** The text of a release, which is also its title. `shown` names the app. */
export function releaseTitle(
  { moves, leaves, before, hostnames }: Pick<ReleaseView, "moves" | "leaves" | "before" | "hostnames">,
  shown: string,
): string {
  const [host, ...others] = hostnames;
  const what = moves
    ? `move ${shown} to a Site`
    : leaves
      ? `move ${shown} to a machine`
      : `${before === null ? "publish" : "release a new version of"} ${shown}`;
  if (host === undefined) return what;
  return `${what} at https://${host}${others.length === 0 ? "" : ` and ${others.length} more`}`;
}

/** What the move of a live Site from Cloudflare to a machine takes along, ends and leaves behind. */
function leaveLines(
  { machine, before, manifest }: ReleaseView,
  active: ActiveConfig,
  names: AskNames,
): readonly AskLine[] {
  const rules = Object.keys(RULES).filter((name) =>
    [...(before?.files ?? []), ...manifest.files].some(({ path }) => path === name),
  );
  return [
    deciding(
      said`Moves the app to the machine ${names.card(machine!)}. Its keys, rows and files leave Cloudflare.`,
    ),
    deciding(
      said`While it moves, the app takes no change and says that nothing was saved, usually for some seconds. Until the new address answers, the app can stay read-only. Reading goes on.`,
    ),
    ...(rules.length === 0 ? [] : [deciding(said`A machine does not read ${rules}, so they end.`)]),
    ...(visitorsReachKitshn(active) ? [deciding(said`${MACHINE_VISITORS}`)] : []),
    deciding(
      said`Cloudflare keeps a copy for 7 days, for site.export and site.upload_read. Nobody can read it after that, and kitshn deletes it then, or at once with the card. Until then it also holds what somebody deletes on the machine.`,
    ),
    deciding(said`The machine deletes what a failed move left, usually after a day, once it is connected.`),
    deciding(said`kitshn cannot move the app back, and it can no longer go back to an earlier time.`),
  ];
}

/** What the page of a release says. The title names the app and its address, or its move. */
export function releaseLines(
  release: ReleaseView,
  names: AskNames,
  /** What it says about its settings. Some of them can rest on approvals (`entriesPage`). */
  settings: (all: readonly InputLine[], also?: readonly string[]) => readonly AskLine[] = settingsRow,
): readonly AskLine[] {
  const { cardId, machine, moves, leaves, before, manifest, artifactDigest } = release;
  const features = featureChanges(manifest.active, cardId, names);
  const hosts = addressChanges(release, names);
  const serves = serveChanges(release);
  const all = fileChanges(release);
  // The features and the addresses can both bring the one line that says that everybody can open the app.
  const rules = ruleChanges(release);
  const what = [...new Set([...features.lines, ...hosts.lines, ...serves.lines, ...rules])];
  const decides = what.filter(({ kind }) => kind !== "detail");
  const rest = said`What the app does and who can open it stay the same.`;
  const summary =
    decides.length > 0 || before === null || leaves
      ? all.lines
      : all.counts !== null
        ? [deciding(said`Only files change: ${all.counts}. ${rest}`)]
        : all.lines.length > 0
          ? [...all.lines, deciding(rest)]
          : release.removes
            ? [deciding(said`The app keeps the same files and settings.`)]
            : [deciding(said`Changes nothing: the app has the same files and settings already.`)];
  const files: ThingFacts = {
    kind: "files",
    name: manifest.files.length === 1 ? "1 file" : `${manifest.files.length} files`,
    short:
      before === null
        ? "Publishes the app"
        : all.counts !== null
          ? all.counts.text
          : all.lines.length > 0
            ? "Replaces all files of the app"
            : "The same files as before",
    group: "now",
  };
  const place = machine === null ? said`kitshn itself` : said`the machine ${names.card(machine)}`;
  // Only a machine applies these settings of a recipe. Nobody gets such a header, so its value can be a secret.
  const unused =
    machine !== null
      ? []
      : [
          ...(manifest.autoindex === true ? [said`the list of files of a folder`] : []),
          ...Object.keys(manifest.headers ?? {})
            .sort()
            .map((name) => said`the header ${name} (value hidden)`),
        ];
  return [
    ...(leaves ? leaveLines(release, leaves, names) : []),
    ...[...summary, ...all.names].map((each) => ({ ...each, thing: files, row: each.text })),
    // Where the app answers and whom that lets in stands open.
    ...hosts.lines,
    ...settings(
      what.filter((each) => !hosts.lines.includes(each)),
      [
        ...(serves.lines.some(({ open }) => !open) ? ["how it answers"] : []),
        ...(rules.length > 0 ? ["its _headers and _redirects"] : []),
      ],
    ),
    ...(unused.length === 0
      ? []
      : [detail(said`Has no effect, because the app runs on no machine: ${unused}`)]),
    ...stays([
      ...features.same,
      ...hosts.same,
      ...serves.same,
      ...all.same,
      ...(before === null || moves || leaves ? [] : [said`where it runs, on ${place}`]),
    ]),
    ...(before === null && !moves ? [detail(said`Runs on ${place}`)] : []),
    ...(manifest.commit === undefined ? [] : [detail(said`Commit: ${manifest.commit}`)]),
    detail(said`Name in its recipe: ${manifest.key}`),
    detail(said`Checksum of the files: ${artifactDigest}`),
  ];
}
