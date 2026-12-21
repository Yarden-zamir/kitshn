// A read that needs a passkey: who starts it, and what the lock says after a person tried.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { BACKGROUND, PluginOpRefused, UNLOCK, type ReadCall } from "../lib/plugin-op.ts";
import { Locked, useLoad } from "./load.tsx";

interface Read {
  readonly call: ReadCall;
  readonly answer: (data: string) => void;
  readonly refuse: (message: string) => void;
}

function setup() {
  const reads: Read[] = [];
  const read = (call: ReadCall) =>
    new Promise<string>((resolve, reject) =>
      reads.push({
        call,
        answer: resolve,
        refuse: (message) => reject(new PluginOpRefused(message, true)),
      }),
    );
  function View({ version }: { readonly version: string }) {
    const { state, locked, unlock, why } = useLoad(read, version);
    if (locked) return <Locked what="the data" onUnlock={unlock} why={why} />;
    return <p>{state.status === "ready" ? state.data : state.status}</p>;
  }
  const { rerender } = render(<View version="1" />);
  const unlock = async () => userEvent.click(await screen.findByRole("button", { name: /Unlock/ }));
  return { reads, unlock, change: (version: string) => rerender(<View version={version} />) };
}

it("reads for a person only once per Unlock, also when the key changes while the prompt waits", async () => {
  const { reads, unlock, change } = setup();
  reads[0]!.refuse("Locked.");
  await unlock();
  change("2");
  change("3");
  expect(reads.map(({ call }) => call)).toEqual([BACKGROUND, UNLOCK, BACKGROUND, BACKGROUND]);
});

it("says why an Unlock failed until a read succeeds, and never why the page's own read did", async () => {
  const { reads, unlock, change } = setup();
  reads[0]!.refuse("Refused in the background.");
  await unlock();
  expect(screen.queryByText("Refused in the background.")).toBeNull();
  reads[1]!.refuse("Passkey confirmation cancelled.");
  expect(await screen.findByText("Passkey confirmation cancelled.")).toBeTruthy();
  // A live change reads again in the background: the reason stays.
  change("2");
  reads[2]!.refuse("Refused in the background.");
  await waitFor(() => expect(screen.queryByText("Refused in the background.")).toBeNull());
  expect(screen.getByText("Passkey confirmation cancelled.")).toBeTruthy();
  await unlock();
  reads[3]!.answer("the secret data");
  expect(await screen.findByText("the secret data")).toBeTruthy();
});
