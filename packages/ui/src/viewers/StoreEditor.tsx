// The keys of a vault (a card with `values_meta`): list (`secrets.list`), reveal and copy, add, change and delete
// (`secrets.set` and `values.set`, `secrets.delete` and `values.delete`), which keys pull request previews get, and the
// metadata of each key (`card.set_capability` of `values_meta`): its expiry, its rotate link and its test and rotate
// Actions, whose health `actions.schedules` answers. A one-click test writes a hidden `http` Action (`actions.configure`).
// `stores.consumers` shows which app reads each key with what rules, which keys apps want here, and checks an edit or
// a delete against every app that reads the key before it is saved.
import { ASKED } from "../lib/op.ts";
import type { Card, CardId, Graph, JsonObject, KeyMeta } from "@kitshn/core/client";
import { capabilityConfig, previewOf, steeringKeyNote, steersPrograms } from "@kitshn/core/client";
import type { StoreConsumers } from "@kitshn/edge/store-env";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { PluginOpRefused, resultNotice } from "../lib/plugin-op.ts";
import { Locked, useLoad, AskLine } from "../panels/load.tsx";
import { Button } from "../primitives/Button.tsx";
import { Dialog } from "../primitives/Dialog.tsx";
import { Field } from "../primitives/Field.tsx";
import { Icon } from "../primitives/Icons.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Toast, ToastRegion } from "../primitives/Toast.tsx";
import { Checkbox, Switch } from "../primitives/Toggle.tsx";
import { cx } from "../primitives/cx.ts";
import { cardFace, cardTitle, cardReference } from "../rooms/face.ts";
import type { EntityNav } from "../rooms/EntityText.tsx";
import {
  actionsOf,
  type ActionSchedule,
  type ActionSchedulesSource,
  type RunAction,
} from "../rooms/actions.ts";
import { KeyDetails, KeyHealth } from "./KeyHealth.tsx";
import {
  holdsAction,
  newTestActionName,
  ownTestAction,
  presetAction,
  withAction,
  type PresetDraft,
} from "./key-health.ts";
import type { useRooms } from "../rooms/store.ts";
import { requestEnvFocus } from "./AppTabs.tsx";
import { STATUS } from "./env-model.ts";
import {
  SECRET_STORE,
  STORE_KEY,
  allowsPreview,
  storeData,
  keyMetaChange,
  type MissingKey,
  type StoreList,
  type StoresSource,
} from "./stores.ts";
import "./env.css";
import { useHold } from "../lib/reload.ts";

const MASK = "••••••••";
const GUARD_DEBOUNCE_MS = 300;
const UNDO_MS = 7000;
const DEPLOY_AGAIN = "The deploy can run again.";

interface Edit {
  readonly key: string;
  readonly value: string;
  readonly preview: string;
}

type Consumer = StoreConsumers["consumers"][number];

/** Whether the app takes the key from here: a param of its workflow (`given`) wins over a key of its own card. */
const takes = (each: Consumer) => each.status !== "given";
/** A consumer that a candidate value would break: it passes now and would not then. */
const breaks = (now: readonly Consumer[], then: readonly Consumer[]) =>
  then.filter((each) => {
    const was = now.find((other) => other.cardId === each.cardId && other.envKey === each.envKey);
    return ["missing", "invalid"].includes(each.status) && was?.status !== each.status;
  });

/** What the form for a new key starts with: secret or plain, or the keys that a link names, one after the other. */
export type AddRequest = { readonly secret: boolean } | { readonly keys: readonly MissingKey[] };

export interface StoreEditorProps {
  readonly addRequest?: AddRequest | null;
  readonly card: Card;
  readonly stores: StoresSource;
  readonly run: ReturnType<typeof useRooms>["run"];
  /** The map, for the bindings of the apps that read the store. */
  readonly graph?: Graph;
  readonly nav?: EntityNav | undefined;
  /** `actions.schedules`, for the health of the test Action of each key. */
  readonly schedules?: ActionSchedulesSource;
  /** Runs the test or rotate Action of a key (`action.<name>`). */
  readonly runAction?: RunAction;
  /** The time that stickers count from; the clock by default. */
  readonly now?: number;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function StoreEditor({
  addRequest,
  card,
  stores,
  run,
  graph,
  nav,
  schedules,
  runAction,
  now,
}: StoreEditorProps) {
  const keys = useLoad((call) => stores.list(card.id, call));
  const load = keys.state;
  // A Worker without the env ops (or a viewer who may not see the apps) shows the keys without their readers.
  const readBy = useLoad((call) => stores.consumers(card.id, undefined, call));
  const usage = readBy.state.status === "ready" ? readBy.state.data : null;
  /** The rows of `actions.schedules`: the health of each test Action. They load again when the Actions change. */
  const cardActions = actionsOf(card);
  const health = useLoad<readonly ActionSchedule[]>(
    async (call) =>
      schedules && cardActions.some((action) => action.schedule !== null || action.trigger !== null)
        ? schedules(card.id, call)
        : [],
    JSON.stringify(card.capabilities.actions ?? null),
  );
  const tests = health.state.status === "ready" ? health.state.data : [];
  const locked = [keys, readBy, health].find((each) => each.locked);
  const [revealed, setRevealed] = useState<ReadonlyMap<string, string>>(new Map());
  const [edit, setEdit] = useState<Edit | null>(null);
  /** The new key, or the key whose edit is on its way. Its form keeps what somebody typed until it is saved. */
  const [saving, setSaving] = useState<string | null>(null);
  const [guard, setGuard] = useState<readonly Consumer[] | null>(null);
  const [deleting, setDeleting] = useState<{
    readonly key: string;
    readonly broken: readonly Consumer[];
  } | null>(null);
  const [undo, setUndo] = useState<{ readonly text: string; readonly restore: () => Promise<void> } | null>(
    null,
  );
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  /** Whether a new key is sealed: picked in the add form, else as the keys that the card holds now. */
  const [sealNew, setSealNew] = useState<boolean | null>(null);
  useHold(edit !== null || newKey !== "" || newValue !== "");
  const valueInput = useRef<HTMLDivElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!addRequest || "keys" in addRequest) return;
    // Never reveal an existing secret draft just because the user navigated to Value.
    if (addRequest.secret || !valueInput.current?.querySelector("input")?.value)
      setSealNew(addRequest.secret);
    else if (valueInput.current.querySelector("input")?.type === "password")
      setNotice("Your draft is still secret. Clear it before adding a plain value.");
  }, [addRequest]);
  useEffect(() => {
    if (addRequest && !("keys" in addRequest)) keyInput.current?.focus();
  }, [addRequest]);
  const [notice, setNotice] = useState<string | null>(null);
  const message = useRef<HTMLParagraphElement>(null);
  // It stands below the form. On a phone that is out of sight, and each new key moves it further down.
  useEffect(() => {
    message.current?.scrollIntoView({ block: "nearest" });
  }, [notice, load]);
  /** The key whose metadata editor is open. */
  const [details, setDetails] = useState<string | null>(null);
  /** The name that a new one-click test takes, drawn again for each key whose details open. */
  const freshTestName = useMemo(() => (details === null ? "" : newTestActionName()), [details]);
  /** The Action that Test now or Rotate now runs. */
  const [busy, setBusy] = useState<string | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Each key is a sealed secret or a plain value. A new key follows the card: plain when every key it holds is plain.
  const sealedByDefault = load.status !== "ready" || load.data.kind === SECRET_STORE;
  const newSecret = sealNew ?? sealedByDefault;
  const data = storeData(card);
  const at = now ?? Date.now();

  /** The keys of a link that the form still asks for. The first one is in the form, unless a draft is. */
  const [asked, setAsked] = useState<readonly MissingKey[]>([]);
  const askFor = (missing: readonly MissingKey[]) => {
    const [next] = missing;
    setAsked(missing);
    setNewKey(next?.key ?? "");
    setNewValue("");
    setSealNew(next?.secret ?? null);
    if (next) requestAnimationFrame(() => valueInput.current?.querySelector("input")?.focus());
  };
  /** Only the list of the keys says which ones the card lacks. Who may not read it gets the empty form. */
  const taken = useRef<AddRequest | null>(null);
  useEffect(() => {
    if (load.status !== "ready" || !addRequest || !("keys" in addRequest)) return;
    if (taken.current === addRequest) return;
    taken.current = addRequest;
    const missing = addRequest.keys.filter(({ key }) => !load.data.keys.some((each) => each.key === key));
    if (missing.length === 0) return setNotice(`This card holds these keys already. ${DEPLOY_AGAIN}`);
    if (newValue === "" && (newKey === "" || newKey === asked[0]?.key)) return askFor(missing);
    setAsked(missing);
    setNotice(`Your draft stays. Save it, and the form asks for ${missing[0]!.key}.`);
  }, [addRequest, load]);

  const reload = () => {
    keys.reload();
    readBy.reload();
    health.reload();
  };
  useEffect(
    () => () => {
      if (undoTimer.current !== null) clearTimeout(undoTimer.current);
    },
    [],
  );

  // The guard of an edit: each app that reads the key, checked as if the typed value were saved.
  const editKey = edit?.key ?? null;
  const editValue = edit?.value ?? "";
  useEffect(() => {
    setGuard(null);
    if (editKey === null || editValue === "" || usage === null) return;
    if (!usage.consumers.some((each) => each.storeKey === editKey)) return;
    let live = true;
    const timer = setTimeout(() => {
      stores.consumers(card.id, { key: editKey, value: editValue }).then(
        (then) => {
          if (live) setGuard(then.consumers.filter((each) => each.storeKey === editKey));
        },
        () => {},
      );
    }, GUARD_DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [editKey, editValue, usage]);

  /** Runs one store change, then lists the keys and refreshes key test health. A refusal shows its reason. */
  const change = async (action: () => Promise<void>) => {
    setNotice(null);
    try {
      await action();
    } catch (error) {
      setNotice(errorText(error));
    }
    reload();
  };
  const offerUndo = (text: string, restore: () => Promise<void>) => {
    setUndo({ text, restore });
    if (undoTimer.current !== null) clearTimeout(undoTimer.current);
    undoTimer.current = setTimeout(() => setUndo(null), UNDO_MS);
  };
  /** Writes the `values_meta` config; a refusal shows its reason. */
  const writeMeta = async (config: JsonObject) => {
    const notice = resultNotice(
      await run("card.set_capability", { cardId: card.id, capability: "values_meta", config }),
    );
    setNotice(notice);
    return notice === null;
  };
  const setAllowInPreviews = (allowInPreviews: boolean) => void writeMeta({ allowInPreviews }).then(reload);
  const setKeyMeta = (key: string, meta: KeyMeta) => writeMeta(keyMetaChange(key, data.keys[key], meta));

  /** Test now or Rotate now: runs an Action of the card by name, then reads the health again. */
  const runKeyAction = async (name: string) => {
    const action = cardActions.find((each) => each.name === name);
    if (action === undefined || runAction === undefined) {
      setNotice(`This card has no Action ${name}.`);
      return;
    }
    setBusy(name);
    setNotice(null);
    try {
      const result = await runAction(card.id, action, {}, { passkey: false });
      if (!result.ok)
        setNotice(
          "askId" in result && !("identityRequest" in result && result.identityRequest)
            ? `${ASKED} Once somebody approved it, do the same again here.`
            : (resultNotice(result) ?? `kitshn refused ${action.title}.`),
        );
      else {
        const done = result.data as { readonly kind?: unknown; readonly exitCode?: unknown };
        setNotice(
          done.kind === "done"
            ? `${action.title} ${done.exitCode === 0 ? "passed" : "failed"}.`
            : `${action.title} started. Its output shows under Jobs.`,
        );
      }
    } catch (error) {
      setNotice(`Could not reach kitshn: ${errorText(error)}`);
    }
    setBusy(null);
    health.reload();
  };

  /** The Action that a one-click test of a key writes: its own test, updated in place, else a new name. */
  const testNameOf = (key: string) => ownTestAction(card, data.keys[key]) ?? freshTestName;
  /** A one-click test: a hidden `http` Action with its schedule, then `testAction` on the key. */
  const saveTest = (key: string, draft: PresetDraft) =>
    void change(async () => {
      const name = testNameOf(key);
      const action = presetAction(draft, key, isSecret(key));
      const own = ownTestAction(card, data.keys[key]);
      if (own === name || !holdsAction(card, name, action)) {
        const written = withAction(card, name, action, own);
        if ("error" in written) throw new Error(written.error);
        await stores.configureActions(card.id, written.actions);
      }
      if (await setKeyMeta(key, { ...data.keys[key], testAction: name })) {
        setDetails(null);
        setNotice(`Saved the test of ${key}. It runs every 8 hours and after each new value.`);
      }
    });
  /** Whether a listed key is a sealed secret. */
  const isSecret = (key: string) =>
    load.status !== "ready" || (load.data.keys.find((each) => each.key === key)?.secret ?? true);

  /** Whether the list came without the value: a secret, or a plain value that the viewer may not read. */
  const covered = (key: string) => load.status !== "ready" || load.data.values[key] === undefined;
  const valueOf = (list: StoreList, key: string) => list.values[key] ?? revealed.get(key) ?? null;

  const reveal = (key: string) =>
    void change(async () => {
      const value = await stores.read(card.id, key);
      setRevealed((current) => new Map(current).set(key, value));
    });
  const hide = (key: string) =>
    setRevealed((current) => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  const copy = (list: StoreList, key: string) =>
    void change(async () => {
      const value = valueOf(list, key) ?? (await stores.read(card.id, key));
      if (!navigator.clipboard) throw new Error("This browser gives no clipboard to the page.");
      await navigator.clipboard.writeText(value);
      setNotice(`Copied ${key}.`);
    });

  /** `saved` takes out of the form what goes on without it: it is saved, or this page sends it after its approvals. */
  const save = async (key: string, value: string, preview: boolean, secret: boolean, saved: () => void) => {
    setSaving(key);
    try {
      await stores.set(card.id, key, value, preview, secret);
      saved();
    } catch (error) {
      if (error instanceof PluginOpRefused && error.request?.combined === true) saved();
      throw error;
    } finally {
      setSaving(null);
    }
  };
  const saveEdit = ({ key, ...typed }: Edit) =>
    void change(async () => {
      const left = { ...typed };
      for (const part of ["value", "preview"] as const)
        if (left[part] !== "")
          await save(key, left[part], part === "preview", isSecret(key), () => {
            left[part] = "";
            setEdit(left.value === "" && left.preview === "" ? null : { key, ...left });
          });
      hide(key);
    });

  /** The name is taken, so what somebody typed for it goes into the form that changes it. */
  const editForm = useRef<HTMLFieldSetElement>(null);
  const editTaken = (key: string) => {
    setEdit({ key, value: newValue, preview: "" });
    setNewKey("");
    setNewValue("");
    requestAnimationFrame(() => {
      editForm.current?.scrollIntoView({ block: "nearest" });
      editForm.current?.querySelector("input")?.focus();
    });
  };

  /** Deletes a key. A plain value offers Undo from the listed value; a secret never pulls plaintext into memory. */
  const deleteKey = (key: string) =>
    void change(async () => {
      const old = !isSecret(key) && load.status === "ready" ? (load.data.values[key] ?? null) : null;
      setEdit(null);
      setDeleting(null);
      hide(key);
      const sealed = isSecret(key);
      await stores.delete(card.id, key, false, sealed);
      if (old !== null)
        offerUndo(`Deleted ${key}.`, () => change(() => stores.set(card.id, key, old, false, sealed)));
    });
  const askDelete = async (key: string) => {
    const readers = usage?.consumers.filter((each) => takes(each) && each.storeKey === key) ?? [];
    if (readers.length === 0) {
      // Only a plain value has an Undo.
      if (isSecret(key)) setDeleting({ key, broken: [] });
      else deleteKey(key);
      return;
    }
    try {
      const then = await stores.consumers(card.id, { key, value: null }, { interactive: true });
      setDeleting({
        key,
        broken: breaks(
          readers,
          then.consumers.filter((each) => each.storeKey === key),
        ),
      });
    } catch (error) {
      setNotice(errorText(error));
    }
  };

  /** Pins this store for a key that it gives with another wired store of the app. */
  const makeWin = (consumer: Consumer) => {
    const app = graph?.cards.get(consumer.cardId as CardId);
    if (app === undefined) return;
    void change(() => stores.setBindings(app.id, { pins: { [consumer.envKey]: card.id } }));
  };
  const openEnv = (consumer: { readonly cardId: string; readonly envKey: string }) => {
    requestEnvFocus(consumer.cardId as CardId, consumer.envKey);
    nav?.onOpenCard?.(consumer.cardId as CardId);
  };

  const isTaken = load.status === "ready" && load.data.keys.some(({ key }) => key === newKey);
  const keyError =
    newKey === "" || STORE_KEY.test(newKey)
      ? isTaken
        ? `This card has ${newKey} already. Use Edit to change it.`
        : null
      : "A key is a variable name, like API_TOKEN.";
  const addKey = () =>
    void change(async () => {
      const rest = asked.filter(({ key }) => key !== newKey);
      await save(newKey, newValue, false, newSecret, () => askFor(rest));
      if (asked.length > 0 && rest.length === 0) setNotice(`That was all. ${DEPLOY_AGAIN}`);
    });

  /** A preview takes no key from the card of the production app, whatever the switch of the key says. */
  const ownVia = previewOf(card) === null ? "its own card, not in previews" : "its own card";
  const readers =
    usage === null
      ? []
      : [
          ...new Set(
            [...usage.consumers.filter(takes), ...usage.all, ...usage.wanted].map((each) => each.cardId),
          ),
        ];
  const affectedApps = (apps: readonly Consumer[]) =>
    [...new Set(apps.map((each) => each.cardId))].map((id) => cardReference(graph, id)).join(", ");
  const appChip = (cardId: string, onClick: () => void) =>
    nav?.onOpenCard ? (
      <button type="button" className="entity-chip entity-card" onClick={onClick}>
        {cardTitle(graph, cardId)}
      </button>
    ) : (
      <strong>{cardTitle(graph, cardId)}</strong>
    );

  return (
    <section className="store" aria-label={`Secrets & values of ${cardFace(card).title}`}>
      {usage !== null && (
        <p className="store-readers">
          {readers.length === 0 ? (
            <span className="muted">No app reads this store.</span>
          ) : (
            <>
              <span className="label">Read by</span>
              {readers.map((cardId) => (
                <span key={cardId}>{appChip(cardId, () => nav?.onOpenCard?.(cardId as CardId))}</span>
              ))}
            </>
          )}
        </p>
      )}
      {usage !== null && usage.wanted.length > 0 && (
        <div className="store-wanted" role="note">
          <Icon name="warn" />
          <span>
            {usage.wanted.map((each, at) => (
              <span key={`${each.cardId}.${each.envKey}`}>
                {at > 0 && ", "}
                <strong>{cardReference(graph, each.cardId)}</strong> wants <code>{each.envKey}</code>
                {each.constraint !== each.kind && ` (${each.constraint})`}
              </span>
            ))}{" "}
            and this card does not have it.
          </span>
          {usage.wanted.map((each) => (
            <Button
              key={`${each.cardId}.${each.envKey}`}
              size="sm"
              variant="primary"
              onClick={() => {
                setNewKey(each.envKey);
                setSealNew(each.kind === "secret");
                requestAnimationFrame(() => valueInput.current?.querySelector("input")?.focus());
              }}
            >
              Add {each.envKey} here
            </Button>
          ))}
        </div>
      )}

      <div className="store-head">
        <span className="label">Secrets & values</span>
        <Switch
          label="Allow in previews"
          checked={data.allowInPreviews}
          onChange={(event) => setAllowInPreviews(event.target.checked)}
        />
      </div>

      {load.status === "loading" && <p className="muted">Loading the keys…</p>}
      {locked && <Locked what="the keys and their readers" onUnlock={locked.unlock} why={locked.why} />}
      <AskLine load={keys} what="the names of the keys, and no value" />
      <AskLine load={readBy} what="the apps that read them" />
      <AskLine load={health} what="the schedules of its tests" />
      {load.status === "failed" && !load.locked && !keys.asks && (
        <p className="matrix-alert" role="alert">
          Could not list the keys: {load.message}
        </p>
      )}
      {load.status === "ready" && (
        <ul className="store-keys" aria-label="Keys">
          {load.data.keys.length === 0 && <li className="muted">No keys yet.</li>}
          {load.data.keys.map(({ key, previewOverride, allowInPreviews }) => {
            const list = load.data;
            const value = valueOf(list, key);
            const secret = isSecret(key);
            const previewValue = secret ? null : (list.previewValues[key] ?? null);
            const refs = usage?.consumers.filter((each) => each.storeKey === key) ?? [];
            const failing = refs.filter((each) => each.status === "invalid");
            const ambiguous = refs.some((each) => each.status === "ambiguous");
            const hidden = refs.some((each) => each.status === "hidden");
            const broken = edit?.key === key && guard !== null ? breaks(refs, guard) : [];
            const meta = data.keys[key];
            const testRow =
              meta?.testAction === undefined
                ? null
                : (tests.find((row) => row.actionName === meta.testAction) ?? null);
            return (
              <li
                key={key}
                className={cx(
                  "store-row",
                  failing.length > 0 && "problem",
                  failing.length === 0 && ambiguous && "amb",
                )}
                aria-label={key}
              >
                <span className="mono store-key">{key}</span>
                <span className="mono store-value clip">{value ?? MASK}</span>
                <span className="store-actions">
                  {usage !== null &&
                    (refs.length === 0 ? (
                      // An app that takes every key of this card may use this one.
                      usage.all.length === 0 && <Tag tone="stone">unused</Tag>
                    ) : failing.length > 0 ? (
                      <Tag tone="coral">fails {affectedApps(failing)}</Tag>
                    ) : !refs.some(takes) ? (
                      <Tag tone="warning">not used</Tag>
                    ) : ambiguous ? (
                      <Tag tone="warning">ambiguous</Tag>
                    ) : hidden ? (
                      <Tag tone="stone">not checked</Tag>
                    ) : (
                      <Tag tone="green">
                        ok for {new Set(refs.filter(takes).map((each) => each.cardId)).size}{" "}
                        {new Set(refs.filter(takes).map((each) => each.cardId)).size === 1 ? "app" : "apps"}
                      </Tag>
                    ))}
                  {covered(key) &&
                    (value === null ? (
                      <Button size="sm" onClick={() => reveal(key)}>
                        Reveal
                      </Button>
                    ) : (
                      <Button size="sm" onClick={() => hide(key)}>
                        Hide
                      </Button>
                    ))}
                  <Button size="sm" onClick={() => copy(list, key)}>
                    Copy
                  </Button>
                  <Button
                    size="sm"
                    pressed={edit?.key === key}
                    onClick={() =>
                      setEdit(
                        edit?.key === key
                          ? null
                          : { key, value: covered(key) ? "" : (value ?? ""), preview: "" },
                      )
                    }
                  >
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    pressed={details === key}
                    onClick={() => setDetails(details === key ? null : key)}
                  >
                    Details
                  </Button>
                </span>
                <KeyHealth
                  keyName={key}
                  meta={meta}
                  test={testRow}
                  now={at}
                  busy={busy}
                  onRun={(name) => void runKeyAction(name)}
                />
                {refs.length > 0 && (
                  <ul className="store-refs" aria-label={`Apps that read ${key}`}>
                    {refs.map((ref) => (
                      <li key={`${ref.cardId}.${ref.envKey}`} className="store-ref">
                        <span aria-hidden="true">→</span>
                        {appChip(ref.cardId, () => openEnv(ref))}
                        {ref.envKey !== key && (
                          <span>
                            as <code>{ref.envKey}</code>
                          </span>
                        )}
                        <code className="muted">
                          {[
                            ref.kind,
                            ref.constraint === ref.kind ? null : ref.constraint,
                            ref.status === "given" ? null : ref.via === "own" ? ownVia : ref.via,
                          ]
                            .filter((part) => part !== null)
                            .join(" · ")}
                        </code>
                        {ref.status === "ambiguous" ? (
                          <>
                            <Tag tone="warning">ambiguous</Tag>
                            <span className="muted">another wired store gives it too</span>
                            <Button size="sm" disabled={graph === undefined} onClick={() => makeWin(ref)}>
                              Make this win
                            </Button>
                          </>
                        ) : ref.status === "given" ? (
                          <span className="muted">{ref.message}</span>
                        ) : ref.status === "hidden" ? (
                          <Tag tone="stone">not checked</Tag>
                        ) : ref.status === "valid" ? (
                          <Tag tone="green">passes</Tag>
                        ) : (
                          <Tag tone={STATUS[ref.status].tone}>
                            {ref.status === "invalid" ? "fails" : STATUS[ref.status].text}
                          </Tag>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                <span className="store-preview">
                  <Checkbox
                    label="Previews"
                    // The map leaves the settings of a key out for somebody who has to ask, and the list has this one.
                    checked={meta === undefined ? allowInPreviews : allowsPreview(data, key)}
                    onChange={(event) =>
                      void setKeyMeta(key, { ...meta, allowInPreviews: event.target.checked }).then(reload)
                    }
                  />
                  {previewOverride && (
                    <Tag tone="violet">Preview value{previewValue === null ? "" : `: ${previewValue}`}</Tag>
                  )}
                </span>
                {details === key && (
                  <KeyDetails
                    keyName={key}
                    secret={secret}
                    meta={meta}
                    testName={testNameOf(key)}
                    actions={capabilityConfig(card, "actions") ?? {}}
                    onSave={(next) =>
                      void setKeyMeta(key, next).then((saved) => {
                        if (saved) setDetails(null);
                      })
                    }
                    onSaveTest={(draft) => saveTest(key, draft)}
                    onCancel={() => setDetails(null)}
                  />
                )}
                {edit?.key === key && (
                  <fieldset
                    className="store-edit"
                    aria-label={`Edit ${key}`}
                    disabled={saving !== null}
                    ref={editForm}
                  >
                    <Field
                      label="Value"
                      type={isSecret(key) ? "password" : "text"}
                      placeholder={covered(key) ? "Type a new value" : ""}
                      autoComplete="off"
                      value={edit.value}
                      onChange={(event) => setEdit({ ...edit, value: event.target.value })}
                    />
                    <Field
                      label="Preview value (for pull request previews)"
                      type={isSecret(key) ? "password" : "text"}
                      placeholder={previewOverride ? "Type to replace it" : "Empty: previews get the value"}
                      autoComplete="off"
                      value={edit.preview}
                      onChange={(event) => setEdit({ ...edit, preview: event.target.value })}
                    />
                    {guard !== null && guard.length > 0 && (
                      <div className={cx("store-guard", broken.length === 0 && "ok")} aria-live="polite">
                        <span>
                          {broken.length > 0
                            ? `Saving this breaks ${affectedApps(broken)}:`
                            : guard.some(takes)
                              ? `Every app that reads ${key} takes this value:`
                              : `No app takes this value:`}
                        </span>
                        <ul className="env-checks">
                          {guard.map((each) => (
                            <li
                              key={`${each.cardId}.${each.envKey}`}
                              className={
                                each.status === "valid"
                                  ? "ok"
                                  : each.status === "hidden" || each.status === "given"
                                    ? "idle"
                                    : "bad"
                              }
                            >
                              {cardReference(graph, each.cardId)} · {each.envKey} · {each.constraint}
                              {each.message !== null && ` · ${each.message}`}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    <span className="store-actions">
                      <Button
                        size="sm"
                        variant={broken.length > 0 ? "danger" : "primary"}
                        disabled={edit.value === "" && edit.preview === ""}
                        onClick={() => saveEdit(edit)}
                      >
                        {broken.length > 0
                          ? `Save anyway · breaks ${affectedApps(broken)}`
                          : saving === key
                            ? "Saving…"
                            : "Save"}
                      </Button>
                      {previewOverride && (
                        <Button
                          size="sm"
                          onClick={() => {
                            setEdit(null);
                            void change(() => stores.delete(card.id, key, true, isSecret(key)));
                          }}
                        >
                          Clear preview value
                        </Button>
                      )}
                      <Button size="sm" variant="danger" onClick={() => void askDelete(key)}>
                        Delete key
                      </Button>
                      <Button size="sm" onClick={() => setEdit(null)}>
                        Cancel
                      </Button>
                    </span>
                  </fieldset>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <form
        className="store-add"
        aria-label="Add a key"
        onSubmit={(event) => {
          event.preventDefault();
          if (newKey !== "" && keyError === null && saving === null) addKey();
        }}
      >
        <Field
          label="Key"
          className="mono"
          placeholder="API_TOKEN"
          spellCheck={false}
          ref={keyInput}
          value={newKey}
          error={keyError}
          onChange={(event) => setNewKey(event.target.value)}
        />
        <div ref={valueInput} className="store-add-value">
          <Field
            label="Value"
            type={newSecret ? "password" : "text"}
            autoComplete="off"
            value={newValue}
            onChange={(event) => setNewValue(event.target.value)}
          />
        </div>
        <Switch
          label="Secret"
          checked={newSecret}
          onChange={(event) => setSealNew(event.currentTarget.checked)}
        />
        <Button
          type="submit"
          size="sm"
          variant="primary"
          disabled={newKey === "" || keyError !== null || saving !== null}
        >
          {saving !== null && saving === newKey ? "Adding…" : "Add key"}
        </Button>
        {steersPrograms(newKey) && (
          <p className="muted" role="note">
            {steeringKeyNote(newKey)}
          </p>
        )}
        {isTaken && (
          <Button size="sm" onClick={() => editTaken(newKey)}>
            Edit {newKey}
          </Button>
        )}
        {load.status === "failed" && newKey !== "" && keyError === null && (
          <p className="muted">
            You do not see which keys this card has. If it has {newKey}, this replaces it.
          </p>
        )}
      </form>

      {notice !== null && (
        <p className="store-notice" role="status" ref={message}>
          {notice}
        </p>
      )}

      <Dialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        heading={`Delete ${deleting?.key ?? ""}?`}
        footer={
          <>
            <Button onClick={() => setDeleting(null)}>Cancel</Button>
            <Button variant="danger" onClick={() => deleting !== null && deleteKey(deleting.key)}>
              {deleting !== null && deleting.broken.length > 0 ? "Delete anyway" : "Delete"}
            </Button>
          </>
        }
      >
        {deleting !== null &&
          (deleting.broken.length === 0 ? (
            <p>
              {usage !== null && "No app loses a value it needs. "}
              {isSecret(deleting.key) && "Nobody can bring a deleted secret back."}
            </p>
          ) : (
            <div className="env-detach">
              <p>These apps lose a value they need. Their next deploy fails:</p>
              <ul className="env-impact">
                {deleting.broken.map((each) => (
                  <li key={`${each.cardId}.${each.envKey}`}>
                    <strong>{cardReference(graph, each.cardId)}</strong> · <code>{each.envKey}</code>{" "}
                    <Tag tone="coral">{STATUS[each.status].text}</Tag>
                  </li>
                ))}
              </ul>
            </div>
          ))}
      </Dialog>

      {undo !== null && (
        <ToastRegion>
          <Toast
            action={{
              label: "Undo",
              onClick: () => {
                const { restore } = undo;
                setUndo(null);
                void restore();
              },
            }}
            onDismiss={() => setUndo(null)}
          >
            {undo.text}
          </Toast>
        </ToastRegion>
      )}
    </section>
  );
}
