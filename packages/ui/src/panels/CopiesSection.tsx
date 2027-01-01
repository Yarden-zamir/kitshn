// "Copies" in Settings: whether there is a copy of kitshn, and a new one for whoever may make it. An owner in person also
// takes one home and sees the recovery key. The key stands only in the state of this section, and goes as soon as the owner leaves the page.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { downloadFile, savesByShare, shareFile } from "../lib/download.ts";
import { plural } from "../lib/format.ts";
import { useHold } from "../lib/reload.ts";
import { onVisibility, tabHidden } from "../lib/visible.ts";
import { Button } from "../primitives/Button.tsx";
import { CopyButton } from "../primitives/CopyButton.tsx";
import { Facts, Row } from "../views/Row.tsx";
import { CopiesMachineRow } from "./CopiesMachine.tsx";
import { MISSING, copySize, copyTime, type CopiesSource, type MayCopy, type StoredCopy } from "./copies.ts";
import { Loaded, messageOf, type Load } from "./load.tsx";
import { REFUSED_INSTALLATION, type InstallationRead } from "./source.ts";
import "./copies.css";

/** For somebody who may make or list copies and not read the state of this installation. */
const UNKNOWN = { missing: null, last: null, problem: null, keySeen: true, machine: null } as const;
/** The list shows this many older copies until somebody opens the rest. */
const OLDER_ROWS = 6;
/** An unknown reason shows no words. */
const REASON: Readonly<Record<string, string | undefined>> = {
  daily: "",
  update: ", before an update",
  asked: ", made by hand",
  return: ", before a return",
};

export interface CopiesSectionProps {
  readonly source: CopiesSource;
  readonly may: MayCopy;
  readonly read: Load<InstallationRead>;
  /** Reads the state again. */
  readonly onReload: () => void;
  readonly now: number;
  /** Health led here: the section comes into view. */
  readonly focused?: boolean;
  readonly onInfrastructure: () => void;
}

/** Each row says itself what its button answered. `key` is the recovery key, any other id the name of a copy. */
type RowId = "newest" | "list" | "make" | "key" | (string & {});

export function CopiesSection(props: CopiesSectionProps) {
  const { source, may, read, onReload, focused = false } = props;
  const section = useRef<HTMLElement>(null);
  useEffect(() => void (may.owner && source.prepare()), [source, may.owner]);
  // The section grows once its state is there.
  useEffect(() => {
    if (!focused) return;
    section.current?.scrollIntoView({ block: "start" });
    section.current?.focus({ preventScroll: true });
  }, [focused, read.status]);
  return (
    <section ref={section} tabIndex={-1} className="ops-group copies" aria-label="Copies">
      <h3>Copies</h3>
      {read.status === "failed" && read.message === REFUSED_INSTALLATION ? (
        may.owner ? (
          <p>{read.message}</p>
        ) : (
          // The state of this installation is another right. The buttons work without it.
          <Copies {...props} copies={null} />
        )
      ) : (
        <Loaded state={read} what="the copies" onRetry={onReload}>
          {({ copies }) => <Copies {...props} copies={copies} />}
        </Loaded>
      )}
    </section>
  );
}

function Copies({
  source,
  may,
  copies: known,
  onReload,
  now,
  onInfrastructure,
}: CopiesSectionProps & { readonly copies: InstallationRead["copies"] | null }) {
  const copies = known ?? UNKNOWN;
  const { missing, last, problem } = copies;
  const [busy, setBusy] = useState<{ readonly id: RowId; readonly text: string } | null>(null);
  const [said, setSaid] = useState<{ readonly id: RowId; readonly text: string } | null>(null);
  const [older, setOlder] = useState<readonly StoredCopy[] | null>(null);
  const [all, setAll] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  /** A file that waits for a tap, because this browser saves it through the share sheet. */
  const [waits, setWaits] = useState<{ readonly id: RowId; readonly file: File } | null>(null);
  const [details, setDetails] = useState(false);
  const [sawKey, setSawKey] = useState(false);
  const keySeen = copies.keySeen || sawKey;
  useHold(busy !== null || waits !== null || key !== null);
  // The switcher of a phone keeps a picture of the page, and Back can bring the page itself. Both come right after this
  // event, so the key goes before it ends.
  useEffect(
    () =>
      onVisibility(() => {
        if (tabHidden()) flushSync(() => setKey(null));
      }),
    [],
  );

  const run = async (id: RowId, text: string, work: () => Promise<string | null>) => {
    setBusy({ id, text });
    setSaid(null);
    try {
      const done = await work();
      if (done !== null) setSaid({ id, text: done });
    } catch (error) {
      setSaid({ id, text: messageOf(error) });
    }
    setBusy(null);
  };
  const save = async (id: RowId, file: File) => {
    const done = "Saved. Every owner gets a message about it.";
    if (!savesByShare(file)) {
      downloadFile(file);
      return done;
    }
    const shared = await shareFile(file);
    setWaits(shared ? null : { id, file });
    return shared ? done : null;
  };
  const download = (id: RowId, which: () => Promise<StoredCopy | undefined>) =>
    run(id, "Downloading…", async () => {
      const copy = await which();
      if (copy === undefined) return "This copy is gone. Make a new one.";
      const blob = await source.read(copy, (received) =>
        setBusy({ id, text: `Downloading ${Math.min(99, Math.floor((received / copy.bytes) * 100))}%` }),
      );
      return save(id, new File([blob], `kitshn-${copy.name}`, { type: "application/json" }));
    });
  const make = () =>
    run("make", "Making a copy…", async () => {
      // "Last copy" is another file after this.
      setWaits(null);
      // A copy that fails changes the state too.
      const made = await source.make().finally(onReload);
      setOlder((list) => list && [made, ...list.filter(({ name }) => name !== made.name)]);
      // kitshn answers the last copy while nothing changed.
      if (known === null)
        return `The last copy is from ${copyTime(made.at, now, true)}. It holds everything.`;
      return made.at === last?.at
        ? "Nothing changed since the last copy, so there is no new one."
        : "Made a copy.";
    });
  const list = () =>
    run("list", "Loading…", async () => {
      setOlder(await source.list());
      return null;
    });
  const show = () =>
    run("key", "Loading…", async () => {
      const given = await source.recoveryKey();
      setSawKey(true);
      if (!tabHidden()) setKey(given);
      return null;
    });

  const button = (
    id: RowId,
    label: string,
    onClick: () => void,
    variant: "default" | "primary" = "default",
  ) =>
    waits?.id === id ? (
      <Button
        size="sm"
        variant="primary"
        onClick={() => void run(id, "Saving…", () => save(id, waits.file))}
        disabled={busy !== null}
      >
        Save the file
      </Button>
    ) : (
      <Button size="sm" variant={variant} disabled={busy !== null} onClick={onClick}>
        {busy?.id === id ? busy.text : label}
      </Button>
    );
  /** The answer of the buttons in a row. */
  const answer = (...ids: readonly RowId[]): ReactNode =>
    said !== null && ids.includes(said.id) ? said.text : null;
  const makeNow = may.make && button("make", "Make a copy now", () => void make(), "primary");
  const row = { now, pill: null };
  const working = missing === null && problem === null && last !== null;
  /** The first one has a row of its own above, unless the viewer may not read that state. */
  const rest = older?.slice(known === null ? 0 : 1) ?? [];

  return (
    <>
      {known !== null && (
        <ul className="rows">
          {missing !== null ? (
            <Row
              {...row}
              icon="database"
              tone="warning"
              name={`No new copies: ${MISSING[missing].what}`}
              text={MISSING[missing].fix}
              {...(missing === "storage" && {
                action: (
                  <Button size="sm" onClick={onInfrastructure}>
                    Infrastructure
                  </Button>
                ),
              })}
            />
          ) : problem !== null ? (
            <Row
              {...row}
              icon="database"
              tone="warning"
              name={
                problem.beforeUpdate ? "The copy before an update is missing" : "The last copy did not work"
              }
              text={`${problem.message} ${last === null ? "There is no copy yet." : `No new one works since ${copyTime(problem.since, now, true)}.`}`}
              action={makeNow}
              status={answer("make")}
            />
          ) : (
            last === null && (
              <Row
                {...row}
                icon="database"
                tone="stone"
                name="No copy yet"
                text="kitshn makes one every night."
                action={makeNow}
                status={answer("make")}
              />
            )
          )}
          {last !== null && (
            <Row
              {...row}
              icon="database"
              tone={last.unknown.length > 0 ? "warning" : working ? "green" : "stone"}
              name="Last copy"
              text={
                <>
                  {copyTime(last.at, now)}, {copySize(last.bytes)}
                  {last.unknown.length > 0 &&
                    `. Without ${plural(last.unknown.length, "entry", "entries")} that this version does not know. Update kitshn, then make a new copy.`}
                </>
              }
              {...(may.owner &&
                missing !== "storage" && {
                  action: button(
                    "newest",
                    "Download",
                    () => void download("newest", async () => (await source.list(true))[0]),
                  ),
                })}
              status={answer("newest", "list", ...(working ? ["make"] : []))}
              open={details && last.unknown.length > 0}
              {...(last.unknown.length > 0 && { onToggle: () => setDetails(!details) })}
            >
              <Facts facts={last.unknown.map((name) => ["Left out", name])} />
            </Row>
          )}
          {may.owner && missing !== "recovery-key" && (
            <Row
              {...row}
              icon="key"
              tone={keySeen ? "stone" : "warning"}
              name={keySeen ? "Recovery key" : "Save the recovery key"}
              text={
                key !== null
                  ? "Keep it in your password manager, apart from the copy."
                  : keySeen
                    ? "It opens the secrets in a copy."
                    : "Nobody looked at it yet. Without it, the secrets in a copy stay closed."
              }
              action={
                key === null ? (
                  button("key", "Show", () => void show(), working && !keySeen ? "primary" : "default")
                ) : (
                  <Button size="sm" onClick={() => setKey(null)}>
                    Hide
                  </Button>
                )
              }
              status={answer("key")}
              open={key !== null}
            >
              {key !== null && (
                <>
                  <code className="ops-secret mono">{key}</code>
                  <div className="row-buttons">
                    <CopyButton text={key} label="Copy the recovery key" />
                    <span className="muted copies-note">Every owner gets a message that you looked.</span>
                  </div>
                </>
              )}
            </Row>
          )}
          {/* Without copies there is nothing to keep, but a chosen machine can always stop. An older server says nothing. */}
          {may.owner && copies.machine !== undefined && (missing === null || copies.machine !== null) && (
            <CopiesMachineRow source={source} machine={copies.machine} onReload={onReload} now={now} />
          )}
        </ul>
      )}
      {(known === null || last !== null) && missing !== "storage" && (
        <div className="ops-row">
          {may.make && (known === null || working) && button("make", "Make a copy now", () => void make())}
          {!may.list ? null : older === null ? (
            button("list", known === null ? "Show the copies" : "Older copies", () => void list())
          ) : (
            <Button
              size="sm"
              pressed
              onClick={() => {
                setOlder(null);
                if (waits?.id !== "newest") setWaits(null);
              }}
            >
              {known === null ? "Show the copies" : "Older copies"}
            </Button>
          )}
        </div>
      )}
      {older !== null &&
        (rest.length === 0 ? (
          <p className="muted">{known === null ? "There is no copy." : "There is no older copy."}</p>
        ) : (
          <>
            <ul className="rows" aria-label="Older copies">
              {(all ? rest : rest.slice(0, OLDER_ROWS)).map((copy) => (
                <Row
                  key={copy.name}
                  {...row}
                  icon="file"
                  tone="plain"
                  name={copyTime(copy.at, now)}
                  text={`${copySize(copy.bytes)}${REASON[copy.reason] ?? ""}`}
                  {...(may.owner && {
                    action: button(copy.name, "Download", () => void download(copy.name, async () => copy)),
                  })}
                  status={answer(copy.name)}
                />
              ))}
            </ul>
            {rest.length > OLDER_ROWS && (
              <div>
                <Button size="sm" aria-expanded={all} onClick={() => setAll(!all)}>
                  {all ? "Show fewer" : `Show ${rest.length - OLDER_ROWS} more`}
                </Button>
              </div>
            )}
          </>
        ))}
      {known === null && answer("make", "list") !== null && <p role="status">{answer("make", "list")}</p>}
      <p className="muted">
        A copy holds people, access, apps, settings and sealed secrets, but no files of pages and no data of
        apps.
      </p>
    </>
  );
}
