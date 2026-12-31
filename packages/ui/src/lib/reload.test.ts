import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RequestView } from "@kitshn/core/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mapRequestWatcher, watchMapRequests } from "./map-requests.ts";
import type { PluginOpResult } from "./op.ts";
import {
  ASK_HOLD_MS,
  askReload,
  checkVersion,
  checkVersionSoon,
  holdPage,
  IDLE_MS,
  LOGIN_COOLDOWN_MS,
  loginExpired,
  loginWorks,
  reloadView,
  resetReload,
  RETURN_MS,
  rulesChanged,
  RULES_IDLE_MS,
  rulesFit,
  SETTLE_MS,
  watchPage,
} from "./reload.ts";
import { noteSignIn, resetSignIn } from "./sign-in-over.ts";

const OLD = "/assets/index-old.js";
const NEW = "/assets/index-new.js";
const live = (entry: string) => () =>
  Promise.resolve(new Response(JSON.stringify({ entries: ["/assets/ask-1.js", entry] })));

const fetcher = vi.fn<() => Promise<Response>>();
const reload = vi.fn();
let stop = () => {};
let state: DocumentVisibilityState = "visible";

/** The page as a build made it. happy-dom must not try to load the script. */
function page(entry: string) {
  Object.assign((window as unknown as { happyDOM: { settings: object } }).happyDOM.settings, {
    handleDisabledFileLoadingAsSuccess: true,
  });
  document.head.innerHTML = `<script type="module" src="${entry}"></script>`;
}
const flush = () => vi.advanceTimersByTimeAsync(0);
async function show(next: DocumentVisibilityState) {
  state = next;
  document.dispatchEvent(new Event("visibilitychange"));
  await flush();
}
const touch = () => window.dispatchEvent(new Event("pointermove"));

beforeEach(() => {
  vi.useFakeTimers();
  state = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state);
  vi.stubGlobal("fetch", fetcher);
  fetcher.mockImplementation(live(NEW));
  page(OLD);
  open();
});
/** A page load: the tab forgets everything except its sessionStorage. */
function open() {
  stop();
  resetReload();
  stop = watchPage(reload);
  touch();
}
afterEach(() => {
  stop();
  document.head.innerHTML = "";
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a newer version", () => {
  it("reloads a hidden tab at once, and only once per version", async () => {
    state = "hidden";
    await checkVersion();
    expect(reload).toHaveBeenCalledTimes(1);
    // A stale cache served the old page again.
    await checkVersion();
    await show("visible");
    await show("hidden");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadView().reason).toBe("version");
    fetcher.mockImplementation(live("/assets/index-newer.js"));
    await checkVersion();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("ends at the button when two versions alternate during a deploy", async () => {
    state = "hidden";
    for (let turn = 0; turn < 10; turn += 1) {
      const [own, other] = turn % 2 === 0 ? [OLD, NEW] : [NEW, OLD];
      page(own);
      fetcher.mockImplementation(live(other));
      await checkVersion();
    }
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("asks a person who touched the tab, and reloads once they leave it alone or hide it", async () => {
    await checkVersion();
    expect(reload).not.toHaveBeenCalled();
    expect(reloadView()).toEqual({ reason: "version", held: false, asked: false });
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1000);
    touch();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1000);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads when the person hides the tab, or presses the button", async () => {
    await checkVersion();
    await show("hidden");
    expect(reload).toHaveBeenCalledTimes(1);
    askReload();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("reloads a tab that came back into view a moment ago, and asks when the answer is late", async () => {
    const answerAfter = (ms: number) => () =>
      new Promise<void>((done) => setTimeout(done, ms)).then(live(NEW));
    await show("hidden");
    await vi.advanceTimersByTimeAsync(5_000);
    fetcher.mockImplementation(answerAfter(RETURN_MS));
    await show("visible");
    await vi.advanceTimersByTimeAsync(RETURN_MS);
    expect(reload).not.toHaveBeenCalled();
    expect(reloadView().reason).toBe("version");
    open();
    fetcher.mockImplementation(live(OLD));
    await checkVersion();
    await show("hidden");
    await vi.advanceTimersByTimeAsync(5_000);
    fetcher.mockImplementation(answerAfter(RETURN_MS - 1));
    await show("visible");
    await vi.advanceTimersByTimeAsync(RETURN_MS - 1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("never reloads a held page, not even after the button, until the last hold ends", async () => {
    state = "hidden";
    const draft = holdPage();
    const upload = holdPage();
    await checkVersion();
    await show("visible");
    await vi.advanceTimersByTimeAsync(IDLE_MS * 2);
    askReload();
    expect(reloadView()).toEqual({ reason: "version", held: true, asked: true });
    draft();
    expect(reload).not.toHaveBeenCalled();
    upload();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each(["visible", "hidden"] as const)(
    "sends an approved change to its end before a %s tab reloads, also after the button",
    async (visibility) => {
      const answer = Promise.withResolvers<PluginOpResult>();
      const retry = vi.fn(() => answer.promise);
      const watcher = watchMapRequests("sam", vi.fn(), vi.fn());
      mapRequestWatcher()!("one", { op: "room.rename", retry });
      await checkVersion();
      if (visibility === "visible") askReload();
      await show(visibility);
      const ready = {
        id: "one",
        op: "room.rename",
        caller: "sam",
        state: "ready",
        expiresAt: Date.now() + 60_000,
      };
      watcher.update([ready as RequestView]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(retry).toHaveBeenCalledOnce();
      expect(reload).not.toHaveBeenCalled();
      answer.resolve({ ok: true, data: {} });
      await flush();
      expect(reload).toHaveBeenCalledOnce();
      watcher.close();
    },
  );

  it("loads once for one press, also when a stale cache serves the old page again", async () => {
    await checkVersion();
    askReload();
    open();
    await checkVersion();
    await show("hidden");
    expect(reload).toHaveBeenCalledOnce();
    expect(reloadView().reason).toBe("version");
  });

  it("lets a page go that waited for an answer it never heard", async () => {
    state = "hidden";
    holdPage(ASK_HOLD_MS);
    await checkVersion();
    await vi.advanceTimersByTimeAsync(ASK_HOLD_MS - 1);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("asks the server again before a late reload, so a tab without network or login stays", async () => {
    state = "hidden";
    const draft = holdPage();
    await checkVersion();
    for (const answer of [
      () => Promise.reject(new TypeError("offline")),
      () => Promise.resolve(new Response("<html>Sign in</html>", { status: 200 })),
      () => Promise.resolve(new Response(null, { status: 302 })),
    ]) {
      fetcher.mockImplementation(answer);
      holdPage()();
      draft();
      await flush();
      expect(reload).not.toHaveBeenCalled();
    }
    fetcher.mockImplementation(live(NEW));
    holdPage()();
    await flush();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("takes the button away when the live build is this one again", async () => {
    await checkVersion();
    fetcher.mockImplementation(live(OLD));
    await checkVersion();
    expect(reloadView().reason).toBeNull();
  });

  it("looks once after the socket came back, however often it dropped", async () => {
    checkVersionSoon();
    await vi.advanceTimersByTimeAsync(SETTLE_MS - 1);
    checkVersionSoon();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("stays when the browser keeps no mark of the reload", async () => {
    vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    state = "hidden";
    await checkVersion();
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("an expired login", () => {
  it("waits for a person, keeps a draft, and reloads once per cooldown", async () => {
    state = "hidden";
    loginExpired(false);
    expect(reload).not.toHaveBeenCalled();
    const draft = holdPage();
    await show("visible");
    expect(reload).not.toHaveBeenCalled();
    expect(reloadView()).toEqual({ reason: "login", held: true, asked: false });
    draft();
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(reload).toHaveBeenCalledTimes(1);
    loginExpired(true);
    expect(reload).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LOGIN_COOLDOWN_MS);
    loginExpired(true);
    expect(reload).toHaveBeenCalledTimes(2);
    loginWorks();
    expect(reloadView().reason).toBeNull();
  });
});

describe("a change of combined approvals", () => {
  it.each([
    ["alone", async () => {}],
    ["with a newer version before it", () => checkVersion()],
    ["with an expired login before it", async () => loginExpired(false)],
  ])("reloads a tab that nobody uses, %s, once", async (_, before) => {
    await before();
    rulesFit();
    rulesChanged();
    // A version, a login that expires and one that works again must not take the reason over.
    await checkVersion();
    loginExpired(false);
    loginWorks();
    expect(reloadView()).toEqual({ reason: "rules", held: false, asked: false });
    await vi.advanceTimersByTimeAsync(RULES_IDLE_MS - 1000);
    touch();
    await vi.advanceTimersByTimeAsync(RULES_IDLE_MS - 1000);
    // Somebody still uses it.
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("reloads a hidden tab at once, and never one with unfinished work", async () => {
    const draft = holdPage();
    rulesFit();
    rulesChanged();
    await vi.advanceTimersByTimeAsync(IDLE_MS * 2);
    await show("hidden");
    expect(reload).not.toHaveBeenCalled();
    draft();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("reloads at once for the button", () => {
    rulesFit();
    rulesChanged();
    askReload();
    expect(reload).toHaveBeenCalledOnce();
  });
});

/** The files whose fields hold no draft of their own, or whose draft lives in a Dialog, which holds the page. */
const NO_HOLD = {
  dialog: [
    "app/Palette.tsx",
    "ask/WebInbox.tsx",
    "panels/JoinDialog.tsx",
    "rooms/ActionGate.tsx",
    "rooms/AddAction.tsx",
    "rooms/CapabilityPicker.tsx",
    "rooms/CardIconPicker.tsx",
    "rooms/CardJobs.tsx",
    "rooms/DeployRefs.tsx",
    "rooms/MemberEditor.tsx",
    "rooms/NewCardDialog.tsx",
    "rooms/NewMemberWizard.tsx",
    "rooms/NewRoomDialog.tsx",
    "rooms/NewScreenDialog.tsx",
    "rooms/SiteTime.tsx",
    "rooms/StartDialog.tsx",
    "rooms/drop/DropDialog.tsx",
  ],
  filter: ["panels/LibraryPanel.tsx", "panels/WhoDirectory.tsx", "views/ActivityView.tsx"],
  // The parent keeps the value and holds the page.
  parent: [
    "primitives/Field.tsx",
    "primitives/Toggle.tsx",
    "rooms/Requirements.tsx",
    "viewers/ActiveSiteAutomation.tsx",
    // The frame holds the page while a name is edited (map-views/frame.tsx).
    "rooms/RoomsMap.tsx",
  ],
};

it("makes every form say whether a reload would lose its draft", () => {
  const src = resolve(import.meta.dirname, "..");
  const read = (file: string) => readFileSync(resolve(src, file), "utf8");
  const silent = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
    .filter((file) => /<(Field|input|textarea|TextArea|NumberField)\b/.test(read(file)))
    .filter((file) => !/use(Draft)?Hold\(/.test(read(file)));
  // A new name here needs `useHold` or `useDraftHold` (lib/reload.ts), or a reason in NO_HOLD.
  expect(silent.sort()).toEqual(Object.values(NO_HOLD).flat().sort());
  for (const file of NO_HOLD.dialog) expect(read(file)).toContain("Dialog");
});

it("never goes to the sign-out at Cloudflare by itself, and does with a press", async () => {
  const assign = vi.fn();
  vi.stubGlobal("location", Object.assign(new URL("https://home.example/"), { assign }));
  try {
    noteSignIn(new Response(null, { status: 401, headers: { "Kitshn-Sign-In": "ended" } }));
    loginExpired(false);
    await vi.advanceTimersByTimeAsync(IDLE_MS * 3);
    await show("hidden");
    await show("visible");
    expect([assign.mock.calls.length, reload.mock.calls.length]).toEqual([0, 0]);
    askReload();
    expect(assign).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
  } finally {
    resetSignIn();
    sessionStorage.clear();
  }
});
