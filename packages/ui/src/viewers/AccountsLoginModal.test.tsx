// The guided login of an account slot: only an https link on an approved origin opens, the machine and its local
// token are named, the localhost redirect is explained with a paste fallback, and a zoneless install gets the command.
import {
  buildGraph,
  type AskId,
  type CardId,
  type RequestView,
  type SessionGrant,
} from "@kitshn/core/client";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { watchMapRequests } from "../lib/map-requests.ts";
import type { SessionHandlers } from "../lib/session.ts";
import { DEMO_ACCOUNTS, demoGraph } from "../rooms/demo.ts";
import type { AccountsSource, LoginTransport } from "./AccountsPanel.tsx";
import { AccountsPanel, accountsOf, slotState } from "./AccountsPanel.tsx";
import AccountsLoginModal, { authLink, decodeLoginLine } from "./AccountsLoginModal.tsx";

const ORIGINS = DEMO_ACCOUNTS.authOrigins;

describe("authLink", () => {
  it("opens only https links on an approved origin", () => {
    expect(authLink("https://claude.ai/oauth/authorize?x=1", ORIGINS)).toEqual({
      ok: true,
      href: "https://claude.ai/oauth/authorize?x=1",
      origin: "https://claude.ai",
      host: "claude.ai",
    });
    const refused = [
      "javascript:alert(1)",
      "http://claude.ai/oauth",
      "https://claude.ai.evil.example/oauth",
      "https://evil.example/https://claude.ai",
      "https://user:pass@claude.ai/oauth",
      "https://claude.ai:8443/oauth",
      "data:text/html,<script>1</script>",
      "not a url",
    ];
    for (const raw of refused) expect(authLink(raw, ORIGINS).ok, raw).toBe(false);
    expect(authLink("https://claude.ai/x", []).ok).toBe(false);
  });
});

describe("decodeLoginLine", () => {
  it("reads the four messages and drops any other line", () => {
    expect(decodeLoginLine('{"kind":"done"}')).toEqual({ kind: "done" });
    expect(decodeLoginLine('{"kind":"error","message":"nope"}')).toEqual({ kind: "error", message: "nope" });
    expect(
      decodeLoginLine(
        '{"kind":"device_code","verificationUrl":"https://a","userCode":"AB-12","expiresAt":5}',
      ),
    ).toEqual({ kind: "device_code", verificationUrl: "https://a", userCode: "AB-12", expiresAt: 5 });
    expect(decodeLoginLine('{"kind":"pkce_redirect","authUrl":"https://a"}')).toEqual({
      kind: "pkce_redirect",
      authUrl: "https://a",
      hint: null,
      expiresAt: null,
    });
    for (const line of ["starting manager", "[1]", '{"kind":"device_code"}', '{"kind":"other"}'])
      expect(decodeLoginLine(line)).toBeNull();
  });
});

describe("slot state", () => {
  it("shows the worst reported state, and never Ready without reports", () => {
    const issues = [
      { kind: "accounts.expiring", severity: "warning", slotId: "claude", since: 1 },
      { kind: "accounts.logged_out", severity: "warning", slotId: "claude", since: 1 },
    ] as const;
    expect(slotState("claude", issues, true)).toBe("logged_out");
    expect(slotState("codex", issues, true)).toBe("ready");
    expect(slotState("codex", [], false)).toBe("unknown");
    // A card-wide accounts.* issue (without slotId) prevents slots from falsely showing Ready.
    expect(slotState("codex", [{ kind: "accounts.error", severity: "warning", since: 1 }], true)).toBe(
      "error",
    );
  });
});

/** A login whose Session the test plays: it answers a Pass, and records stdin as decoded lines. */
function fakeLogin(result: Awaited<ReturnType<AccountsSource["login"]>> | null = null) {
  const lines: unknown[] = [];
  let handlers: SessionHandlers | null = null;
  const close = vi.fn();
  const grant: SessionGrant = {
    kind: "session",
    jobId: "job-1" as SessionGrant["jobId"],
    placeId: "attic" as CardId,
    pass: "pass-1" as SessionGrant["pass"],
    expiresAt: Date.now() + 60_000,
    direct: "",
    relay: "",
  };
  const transport: LoginTransport = {
    thumbprint: async () => "thumb",
    open(_grant, next, stdin) {
      handlers = next;
      void (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of stdin)
          for (const line of decoder.decode(chunk).split("\n").filter(Boolean)) lines.push(JSON.parse(line));
      })();
      return close;
    },
  };
  const login = vi.fn<AccountsSource["login"]>(async () => result ?? { ok: true, data: grant });
  const source: AccountsSource = { login, logout: vi.fn(async () => {}), transport };
  const say = async (message: object) => {
    await act(async () => {
      handlers?.onReady();
      handlers?.onOutput("stdout", `${JSON.stringify(message)}\n`);
    });
  };
  return { source, login, lines, close, say };
}

function renderModal(source: AccountsSource, { zoneless = false, slot = 0 } = {}) {
  const graph = buildGraph(demoGraph(Date.now()));
  const card = graph.cards.get("agent-accounts" as CardId)!;
  const view = accountsOf(card);
  const onClose = vi.fn();
  render(
    <AccountsLoginModal
      card={card}
      slot={view.slots[slot]!}
      machineName="attic"
      authOrigins={view.authOrigins}
      source={source}
      onClose={onClose}
      zoneless={zoneless}
    />,
  );
  return { dialog: screen.getByRole("dialog"), onClose };
}

const start = async () => userEvent.click(screen.getByRole("button", { name: /Continue with passkey/ }));

describe("AccountsLoginModal", () => {
  it("says where the token lives, then opens an approved link in a new tab with its host in full", async () => {
    const { source, login, say } = fakeLogin();
    const { dialog } = renderModal(source);
    expect(
      within(dialog).getByText(
        (_, node) =>
          node?.textContent ===
          "Signing in stores a local refresh token for this slot on attic. kitshn relays the sign-in through its Session and stores no code or token.",
      ),
    ).toBeTruthy();
    await start();
    expect(login).toHaveBeenCalledWith("agent-accounts", "claude", "thumb");
    await say({
      kind: "pkce_redirect",
      authUrl: "https://claude.ai/oauth/authorize?state=1",
      hint: "Use Max",
    });
    const link = within(dialog).getByRole("link", { name: "Open the sign-in page" });
    expect(link.getAttribute("href")).toBe("https://claude.ai/oauth/authorize?state=1");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(within(dialog).getByText("claude.ai")).toBeTruthy();
    expect(within(dialog).getByText("Note from attic: Use Max")).toBeTruthy();
    expect(within(dialog).getByRole("note").textContent).toContain("localhost");
    expect(within(dialog).getByRole("note").textContent).toContain("instead of attic");
  });

  it.each([
    ["javascript:alert(document.cookie)"],
    ["http://claude.ai/oauth/authorize"],
    ["https://claude-ai.login.example/oauth"],
  ])("refuses to link %s and warns instead", async (authUrl) => {
    const { source, say } = fakeLogin();
    const { dialog } = renderModal(source);
    await start();
    await say({ kind: "pkce_redirect", authUrl });
    expect(within(dialog).queryByRole("link")).toBeNull();
    expect(within(dialog).getByRole("alert").textContent).toContain("kitshn did not open this sign-in link.");
    expect(dialog.innerHTML).not.toContain(`href="${authUrl}`);
  });

  it("checks the device code link the same way and shows the code to copy", async () => {
    const { source, say } = fakeLogin();
    const { dialog } = renderModal(source, { slot: 1 });
    await start();
    await say({ kind: "device_code", verificationUrl: "https://evil.example/device", userCode: "WXYZ-4821" });
    expect(within(dialog).queryByRole("link")).toBeNull();
    expect(within(dialog).getByText("WXYZ-4821")).toBeTruthy();
    await say({
      kind: "device_code",
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "WXYZ-4821",
    });
    expect(within(dialog).getByRole("link", { name: "Open the sign-in page" }).getAttribute("href")).toBe(
      "https://auth.openai.com/codex/device",
    );
  });

  it("sends a pasted redirect on stdin, then finishes on done", async () => {
    const { source, lines, say } = fakeLogin();
    const { dialog } = renderModal(source);
    await start();
    await say({ kind: "pkce_redirect", authUrl: "https://claude.ai/oauth" });
    await userEvent.type(
      within(dialog).getByLabelText("Redirect address or code"),
      "http://localhost:54545/callback?code=abc",
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Send to attic" }));
    await vi.waitFor(() =>
      expect(lines).toEqual([{ kind: "callback", value: "http://localhost:54545/callback?code=abc" }]),
    );
    await say({ kind: "done" });
    expect(within(dialog).getByText("Signed in. attic keeps the login for this slot.")).toBeTruthy();
  });

  it("cancels the login on the machine", async () => {
    const { source, lines, say, close } = fakeLogin();
    const { dialog } = renderModal(source);
    await start();
    await say({ kind: "pkce_redirect", authUrl: "https://claude.ai/oauth" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel sign-in" }));
    await vi.waitFor(() => expect(lines).toEqual([{ kind: "cancel" }]));
    await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(within(dialog).getByText("Sign-in cancelled. Nothing changed on attic.")).toBeTruthy();
  });

  it("shows a refusal and the error of the manager", async () => {
    const refused = fakeLogin({ ok: false, error: { code: "refused", message: "Only control signs in." } });
    const { dialog } = renderModal(refused.source);
    await start();
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "kitshn refused the login: Only control signs in.",
    );
  });

  it("says why the passkey prompt ended", async () => {
    const message = "Passkey confirmation cancelled.";
    const { dialog } = renderModal(fakeLogin({ ok: false, error: { code: "passkey", message } }).source);
    await start();
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      `The login needs a fresh passkey. ${message}`,
    );
  });

  it("waits in the window until everybody approved, and signs in there in the same attempt", async () => {
    const watch = watchMapRequests("you", () => {}, vi.fn());
    const requests = (state: string, answered: boolean) =>
      [
        {
          id: "one",
          op: "accounts.login",
          caller: "you",
          state,
          expiresAt: Date.now() + 60_000,
          rows: [{ kind: "approval", label: "Dana", answered }],
        },
      ] as unknown as RequestView[];
    const { source, login, say } = fakeLogin();
    const asks = { ok: false, askId: "one" as AskId, identityRequest: true } as const;
    login.mockResolvedValueOnce(asks);
    const { dialog } = renderModal(source);
    await start();
    await within(dialog).findByText(/Keep this window open/);
    act(() => watch.update(requests("pending", false)));
    await within(dialog).findByText("Waiting for Dana to approve.");
    expect(login).toHaveBeenCalledTimes(1);
    await act(async () => watch.update(requests("ready", true)));
    expect(login).toHaveBeenCalledTimes(2);
    await say({ kind: "done" });
    await within(dialog).findByText(/^Signed in/);
    // A window that somebody closed signs nobody in, also once everybody approved.
    login.mockResolvedValueOnce(asks);
    cleanup();
    renderModal(source);
    await start();
    await screen.findByText(/Keep this window open/);
    await userEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
    await act(async () => watch.update(requests("ready", true)));
    expect(login).toHaveBeenCalledTimes(3);
    watch.close();
  });

  it("explains local sign-in on a zoneless install and opens no Session", async () => {
    const { source, login } = fakeLogin();
    const { dialog } = renderModal(source, { zoneless: true });
    expect(within(dialog).getByText(/Sign in directly on/)).toBeTruthy();
    expect(within(dialog).getByText("claude")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /Continue with passkey/ })).toBeNull();
    expect(login).not.toHaveBeenCalled();
  });

  it("does not open a Session if cancelled while waiting for accounts.login", async () => {
    let resolveLogin!: (value: Awaited<ReturnType<AccountsSource["login"]>>) => void;
    const open = vi.fn(() => () => {});
    const source: AccountsSource = {
      login: () =>
        new Promise((resolve) => {
          resolveLogin = resolve;
        }),
      logout: vi.fn(async () => {}),
      transport: { thumbprint: async () => "thumb", open },
    };
    const { dialog } = renderModal(source);
    await start();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel sign-in" }));
    await act(async () => {
      resolveLogin({
        ok: true,
        data: {
          kind: "session",
          jobId: "job-late" as SessionGrant["jobId"],
          placeId: "attic" as CardId,
          pass: "pass-late" as SessionGrant["pass"],
          expiresAt: Date.now() + 60_000,
          direct: "",
          relay: "",
        },
      });
    });
    expect(open).not.toHaveBeenCalled();
  });

  it("hides Log out when loginOp is absent and renders logout failures inside the dialog", async () => {
    const graph = buildGraph(demoGraph(Date.now()));
    const card = graph.cards.get("agent-accounts" as CardId)!;
    const noLoginCard = {
      ...card,
      capabilities: {
        ...card.capabilities,
        accounts: {
          ...card.capabilities.accounts!,
          config: { slots: DEMO_ACCOUNTS.slots },
        },
      },
    };
    const { unmount } = render(
      <AccountsPanel
        card={noLoginCard}
        graph={graph}
        viewer={"you" as never}
        now={Date.now()}
        issues={[{ kind: "accounts.error", severity: "warning", since: 1, detail: "Keyring locked" }]}
        issuesKnown
      />,
    );
    expect(screen.queryByRole("button", { name: "Log out" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("Keyring locked");
    unmount();

    const failSource: AccountsSource = {
      login: vi.fn(async () => ({ ok: false as const, error: { code: "refused" as const, message: "no" } })),
      logout: vi.fn(async () => {
        throw new Error("Manager refused logout");
      }),
    };
    render(
      <AccountsPanel
        card={card}
        graph={graph}
        viewer={"you" as never}
        now={Date.now()}
        source={failSource}
        issues={[]}
        issuesKnown
      />,
    );
    await userEvent.click(screen.getAllByRole("button", { name: "Log out" })[0]!);
    const confirmDialog = screen.getByRole("dialog");
    await userEvent.click(within(confirmDialog).getByRole("button", { name: "Log out" }));
    expect(within(confirmDialog).getByRole("alert").textContent).toContain("Manager refused logout");
  });
});
