// The keys of a `secret-store` or `value-store` card: list (`stores.list`), reveal and copy (`stores.read`), add,
// change and delete (`stores.set`, `stores.delete`), and which keys pull request previews get (`card.set_data`).
import type { Card, OpInput } from "@kitshn/core/client";
import { useEffect, useState } from "react";
import { resultNotice } from "../lib/op.ts";
import { Button } from "../primitives/Button.tsx";
import { Field } from "../primitives/Field.tsx";
import { Tag } from "../primitives/Tag.tsx";
import { Checkbox, Switch } from "../primitives/Toggle.tsx";
import type { useRooms } from "../rooms/store.ts";
import {
  SECRET_STORE,
  STORE_KEY,
  allowsPreview,
  storeData,
  type StoreList,
  type StoresSource,
} from "./stores.ts";

const MASK = "••••••••";

type Load =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly list: StoreList }
  | { readonly status: "failed"; readonly message: string };

interface Edit {
  readonly key: string;
  readonly value: string;
  readonly preview: string;
}

export interface StoreEditorProps {
  readonly card: Card;
  readonly stores: StoresSource;
  readonly run: ReturnType<typeof useRooms>["run"];
}

export function StoreEditor({ card, stores, run }: StoreEditorProps) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [revealed, setRevealed] = useState<ReadonlyMap<string, string>>(new Map());
  const [edit, setEdit] = useState<Edit | null>(null);
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const secret = card.kind === SECRET_STORE;
  const data = storeData(card);

  const reload = async () => {
    try {
      setLoad({ status: "ready", list: await stores.list(card.id) });
    } catch (error) {
      setLoad({ status: "failed", message: error instanceof Error ? error.message : String(error) });
    }
  };
  useEffect(() => {
    void reload();
    // The card panel is keyed by card, so the list loads once per card.
  }, []);

  /** Runs one store change, then lists the keys again. A refusal shows its reason. */
  const change = async (action: () => Promise<void>) => {
    setNotice(null);
    try {
      await action();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
    await reload();
  };
  const setData = async (patch: OpInput<"card.set_data">["data"]) => {
    setNotice(resultNotice(await run("card.set_data", { cardId: card.id, data: patch })));
  };

  const valueOf = (list: StoreList, key: string) =>
    list.kind === SECRET_STORE ? (revealed.get(key) ?? null) : (list.values[key] ?? "");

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

  const saveEdit = (current: Edit) =>
    void change(async () => {
      setEdit(null);
      if (current.value !== "") await stores.set(card.id, current.key, current.value, false);
      if (current.preview !== "") await stores.set(card.id, current.key, current.preview, true);
      hide(current.key);
    });

  const keyError =
    newKey === "" || STORE_KEY.test(newKey) ? null : "A key is a variable name, like API_TOKEN.";
  const addKey = () =>
    void change(async () => {
      await stores.set(card.id, newKey, newValue, false);
      setNewKey("");
      setNewValue("");
    });

  return (
    <section className="store" aria-label={`${secret ? "Secrets" : "Values"} of ${card.id}`}>
      <div className="store-head">
        <span className="label">{secret ? "Secrets" : "Values"}</span>
        <Switch
          label="Allow in previews"
          checked={data.allowInPreviews}
          onChange={(event) => void setData({ allowInPreviews: event.target.checked })}
        />
      </div>

      {load.status === "loading" && <p className="muted">Loading the keys…</p>}
      {load.status === "failed" && (
        <p className="matrix-alert" role="alert">
          Could not list the keys: {load.message}
        </p>
      )}
      {load.status === "ready" && (
        <ul className="store-keys" aria-label="Keys">
          {load.list.keys.length === 0 && <li className="muted">No keys yet.</li>}
          {load.list.keys.map(({ key, previewOverride }) => {
            const list = load.list;
            const value = valueOf(list, key);
            const previewValue = list.kind === SECRET_STORE ? null : (list.previewValues[key] ?? null);
            return (
              <li key={key} className="store-row" aria-label={key}>
                <span className="mono store-key">{key}</span>
                <span className="mono store-value clip">{value ?? MASK}</span>
                <span className="store-actions">
                  {secret &&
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
                        edit?.key === key ? null : { key, value: secret ? "" : (value ?? ""), preview: "" },
                      )
                    }
                  >
                    Edit
                  </Button>
                </span>
                <span className="store-preview">
                  <Checkbox
                    label="Previews"
                    checked={allowsPreview(data, key)}
                    onChange={(event) =>
                      void setData({
                        keys: { ...data.keys, [key]: { allowInPreviews: event.target.checked } },
                      })
                    }
                  />
                  {previewOverride && (
                    <Tag tone="violet">Preview value{previewValue === null ? "" : `: ${previewValue}`}</Tag>
                  )}
                </span>
                {edit?.key === key && (
                  <div className="store-edit" role="group" aria-label={`Edit ${key}`}>
                    <Field
                      label="Value"
                      type={secret ? "password" : "text"}
                      placeholder={secret ? "Type a new value" : ""}
                      autoComplete="off"
                      value={edit.value}
                      onChange={(event) => setEdit({ ...edit, value: event.target.value })}
                    />
                    <Field
                      label="Preview value (for pull request previews)"
                      type={secret ? "password" : "text"}
                      placeholder={previewOverride ? "Type to replace it" : "Empty: previews get the value"}
                      autoComplete="off"
                      value={edit.preview}
                      onChange={(event) => setEdit({ ...edit, preview: event.target.value })}
                    />
                    <span className="store-actions">
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={edit.value === "" && edit.preview === ""}
                        onClick={() => saveEdit(edit)}
                      >
                        Save
                      </Button>
                      {previewOverride && (
                        <Button
                          size="sm"
                          onClick={() => {
                            setEdit(null);
                            void change(() => stores.delete(card.id, key, true));
                          }}
                        >
                          Clear preview value
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => {
                          setEdit(null);
                          hide(key);
                          void change(() => stores.delete(card.id, key, false));
                        }}
                      >
                        Delete key
                      </Button>
                      <Button size="sm" onClick={() => setEdit(null)}>
                        Cancel
                      </Button>
                    </span>
                  </div>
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
          if (newKey !== "" && keyError === null) addKey();
        }}
      >
        <Field
          label="Key"
          className="mono"
          placeholder="API_TOKEN"
          spellCheck={false}
          value={newKey}
          error={keyError}
          onChange={(event) => setNewKey(event.target.value)}
        />
        <Field
          label="Value"
          type={secret ? "password" : "text"}
          autoComplete="off"
          value={newValue}
          onChange={(event) => setNewValue(event.target.value)}
        />
        <Button type="submit" size="sm" variant="primary" disabled={newKey === "" || keyError !== null}>
          Add key
        </Button>
      </form>

      {notice !== null && (
        <p className="store-notice" role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
