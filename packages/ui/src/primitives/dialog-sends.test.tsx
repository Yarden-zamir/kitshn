// A dialog stays open while its change is on its way, so nobody misses a refusal or an answer that shows only once.
// `postOp` tells it, so a new dialog cannot forget it.
import { buildGraph, type MemberId } from "@kitshn/core/client";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startTransition, useState, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onLateAnswer } from "../lib/map-requests.ts";
import { callOp, subscribeLoginPrompt } from "../lib/op.ts";
import { JoinDialog } from "../panels/JoinDialog.tsx";
import { PauseDialog } from "../panels/PauseDialog.tsx";
import { MemberEditor } from "../rooms/MemberEditor.tsx";
import { demoGraph, demoRoomsSource } from "../rooms/demo.ts";
import { Button } from "./Button.tsx";
import { Dialog } from "./Dialog.tsx";

afterEach(() => vi.restoreAllMocks());

/** Each call waits until the test answers it. */
function server() {
  const answers: ((response: Response) => void)[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
  const answer = (body: object) =>
    act(async () => {
      answers.shift()!(Response.json(body));
      await new Promise((resolve) => setTimeout(resolve));
    });
  const sent = () => waitFor(() => expect(answers).toHaveLength(1));
  return { answer, sent };
}
const REFUSED = { ok: false, error: { code: "refused", message: "Not today." } };
const dialog = () => screen.getByRole<HTMLDialogElement>("dialog");
/** happy-dom does not know that a fieldset disables its buttons. */
const isOff = (name: string) => screen.getByRole("button", { name }).closest("fieldset")!.disabled;

/** Every way out of a dialog, also the one that a browser forces. */
const tryToLeave = () => {
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  const cancel = new Event("cancel", { cancelable: true });
  act(() => {
    dialog().dispatchEvent(escape);
    dialog().dispatchEvent(cancel);
    dialog().click();
    dialog().close();
  });
  return { escape: escape.defaultPrevented, cancel: cancel.defaultPrevented };
};

const graph = buildGraph(demoGraph(Date.now()));
const dana = graph.members.get("dana" as MemberId)!;
const call = (name: string, input: unknown) => callOp(name as never, input as never) as never;
const snapshotOf = () => demoRoomsSource({ latencyMs: 0, live: false }).load();
type Snapshot = Awaited<ReturnType<typeof snapshotOf>>;

const DIALOGS: Record<string, readonly [string, (onClose: () => void, snapshot: Snapshot) => ReactElement]> =
  {
    "Add a machine": [
      "Make join command",
      (onClose, snapshot) => (
        <JoinDialog
          graph={graph}
          snapshot={snapshot}
          now={Date.now()}
          run={call as never}
          origin="https://kit.example.com"
          onClose={onClose}
        />
      ),
    ],
    "Pause kitshn": [
      "Lockdown",
      (onClose) => (
        <PauseDialog mode="off" setPause={(input) => call("pause.set", input) as never} onClose={onClose} />
      ),
    ],
    "Edit a Member": [
      "Save",
      (onClose, snapshot) => (
        <MemberEditor
          graph={graph}
          snapshot={snapshot}
          member={dana}
          runCall={({ name, input }) => call(name, input) as never}
          devices={{} as never}
          onNotice={() => {}}
          onClose={onClose}
        />
      ),
    ],
  };

describe("a dialog whose change is on its way", () => {
  it.each(Object.entries(DIALOGS))("%s stays, and shows the refusal", async (_, [button, open]) => {
    const { answer, sent } = server();
    const onClose = vi.fn();
    render(open(onClose, await snapshotOf()));
    fireEvent.click(screen.getByRole("button", { name: button }));
    await sent();
    expect(dialog().getAttribute("aria-busy")).toBe("true");
    expect(isOff("Cancel")).toBe(true);
    expect(tryToLeave()).toEqual({ escape: true, cancel: true });
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog().open).toBe(true);
    await answer(REFUSED);
    expect((await screen.findByRole("alert")).textContent).toContain("Not today.");
    expect(isOff("Cancel")).toBe(false);
    expect(tryToLeave()).toEqual({ escape: false, cancel: false });
    expect(onClose).toHaveBeenCalled();
  });

  it("comes back where its owner keeps it open", () => {
    render(<Dialog open onClose={() => {}} heading="Here" children="text" />);
    act(() => dialog().close());
    expect(dialog().open).toBe(true);
  });

  it("closes once, for its owner too", () => {
    const closed = vi.fn();
    function Owner() {
      const [open, setOpen] = useState(true);
      const close = () => {
        closed();
        setOpen(false);
      };
      return (
        <Dialog
          open={open}
          onClose={close}
          heading="Here"
          footer={<Button onClick={close}>Done</Button>}
          children=""
        />
      );
    }
    render(<Owner />);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(closed).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stays also when the change goes out in a transition, as those of the map do", async () => {
    const { answer, sent } = server();
    render(<Dialog open onClose={() => {}} heading="Here" children="text" />);
    act(() => startTransition(async () => void (await callOp("room.create" as never, {} as never))));
    await sent();
    expect(dialog().getAttribute("aria-busy")).toBe("true");
    await answer({ ok: true, data: {} });
    expect(dialog().getAttribute("aria-busy")).toBe("false");
  });

  it("is free while it only reads", async () => {
    const { answer, sent } = server();
    render(<Dialog open onClose={() => {}} heading="Here" children="text" />);
    void callOp("state.readiness" as never, {} as never);
    await sent();
    expect(dialog().getAttribute("aria-busy")).toBe("false");
    await answer({ ok: true, data: {} });
  });
});

describe("an answer that takes too long", () => {
  const told = vi.fn();
  let stop = () => {};
  beforeEach(() => {
    vi.useFakeTimers();
    told.mockClear();
    stop = onLateAnswer(told);
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const LATE = /kitshn has not answered yet. The change may still go through./;
  function Owner({
    onClose,
    busy = false,
  }: {
    readonly onClose?: () => void;
    readonly busy?: boolean | string;
  }) {
    const [open, setOpen] = useState(true);
    const close = () => {
      onClose?.();
      setOpen(false);
    };
    return (
      <Dialog
        open={open}
        busy={busy}
        onClose={close}
        lateLoss="The command is lost."
        heading="Here"
        footer={
          <Button onClick={() => void callOp("room.create" as never, {} as never).catch(() => {})}>
            Send
          </Button>
        }
      >
        text
      </Dialog>
    );
  }
  /** Sends, waits until the dialog lets go, and answers. */
  const send = async (answer: Response | Error, leave: boolean) => {
    let settle: () => void = () => {};
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          settle = () => (answer instanceof Response ? resolve(answer) : reject(answer));
        }),
    );
    render(<Owner />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await pass(0);
    await pass(9_900);
    expect(screen.queryByText(LATE)).toBeNull();
    await pass(200);
    expect(screen.getByRole("status").textContent).toContain("The command is lost.");
    // Nobody sends it twice.
    expect(isOff("Send")).toBe(true);
    if (leave) fireEvent.click(screen.getByRole("button", { name: "Close" }));
    settle();
    await pass(0);
  };

  it("lets the person go, and the map says that the change went through", async () => {
    await send(Response.json({ ok: true, data: {} }), true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(told.mock.calls).toEqual([["The change that you did not wait for went through."]]);
  });
  it("tells a refusal too", async () => {
    await send(Response.json(REFUSED), true);
    expect(told.mock.calls).toEqual([
      ["The change that you did not wait for did not go through: Not today."],
    ]);
  });
  it("tells the map nothing while the dialog is there, which goes on as before", async () => {
    await send(Response.json(REFUSED), false);
    expect(told).not.toHaveBeenCalled();
    expect(screen.queryByText(LATE)).toBeNull();
    expect(isOff("Send")).toBe(false);
  });
  it("closes with Escape too", async () => {
    const onClose = vi.fn();
    render(<Owner onClose={onClose} busy />);
    await pass(9_000);
    expect(tryToLeave().escape).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    await pass(2_000);
    expect(tryToLeave().escape).toBe(false);
    expect(onClose).toHaveBeenCalled();
  });
  it("counts from the last step of work that moves", async () => {
    const { rerender } = render(<Owner busy="1 of 3" />);
    await pass(9_000);
    rerender(<Owner busy="2 of 3" />);
    await pass(9_000);
    expect(screen.queryByText(LATE)).toBeNull();
    await pass(2_000);
    expect(screen.getByText(LATE)).toBeTruthy();
    rerender(<Owner busy="3 of 3" />);
    expect(screen.queryByText(LATE)).toBeNull();
  });
  it("does not count while somebody confirms a passkey", async () => {
    const stopPrompt = subscribeLoginPrompt(() => {});
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 302 }));
    render(<Owner />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await pass(60_000);
    expect(screen.queryByText(LATE)).toBeNull();
    expect(isOff("Send")).toBe(true);
    stopPrompt();
    await pass(0);
  });
});

describe("all dialogs", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const sources = (readdirSync(root, { recursive: true }) as string[])
    .filter((file) => /\.tsx?$/.test(file) && !file.includes(".test."))
    .map((file) => ({ file, text: readFileSync(root + file, "utf8") }));
  const files = (pattern: RegExp) =>
    sources.flatMap(({ file, text }) => (pattern.test(text) ? [file] : [])).toSorted();

  it("are the one component", () => {
    // The page of a used up day has nothing to send and nowhere to go back to.
    // A question belongs to a call that waits for it, so it can never wait for a call itself.
    expect(files(/<dialog\b|\.showModal\(/)).toEqual([
      "ask/PageQuestions.tsx",
      "lib/PlanBoundary.tsx",
      "primitives/Dialog.tsx",
    ]);
    expect(files(/<Dialog\b/).length).toBeGreaterThan(25);
  });

  it("send every change through a place that tells them", () => {
    // Who asks the network by itself. A new file here has to tell the dialog of its changes (`dialogSends`).
    const reads = [
      "lib/kernel.ts",
      "lib/plugin-op.ts",
      "lib/reload.ts",
      "lib/ws.ts",
      "map-views/view-images.ts",
    ];
    const noDialog = [
      // The approval page and the Inbox, which show their own steps.
      "ask/identity.ts",
      // The places of the cards. The map saves them by itself.
      "rooms/source.ts",
      // Mute in the list of Health.
      "views/health.ts",
    ];
    const tells = ["lib/op.ts", "panels/Infrastructure.tsx", "panels/source.ts"];
    expect(files(/\bfetch\(|fetchWithAuthRedirect\(/)).toEqual([...reads, ...noDialog, ...tells].toSorted());
    expect(files(/\bdialogSends[<(]/)).toEqual([...tells, "lib/map-requests.ts"].toSorted());
  });
});
