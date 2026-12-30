---
name: kitshn-ui
description: The reconciled tick3d neo-brutalism UI standard for kitshn v3 (React 19 + Vite + pure CSS). Warm paper/obsidian canvas, 1.5px ink borders, hard offset shadows, yellow accent, strict corner-radius grammar (12px/8px/5px/4px), Bricolage Grotesque + JetBrains Mono, light and dark mode, and standard accessible controls. Use for every kitshn v3 web view, component, overlay, and the standalone mobile /ask/<askId> route.
---

# kitshn v3 UI Standard (Reconciled tick3d)

This is the simplified, reconciled visual and component standard for kitshn v3 (matching `kitshn.com` and the `kitshn-rooms.html` prototype). Use pure CSS with these tokens and shared React 19 primitives — no Tailwind, no native browser controls, no continuous animations.

## 1. Design Tokens

```css
@import url("https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400;12..96,600;12..96,700;12..96,800&family=JetBrains+Mono:wght@400;600&display=swap");

:root, [data-theme="light"] {
  color-scheme: light;
  --canvas: #fbfbf9;
  --dots: #19191b18;
  --surface: #ffffff;
  --raised: #f4f4f2;
  --tint: #fff7d1;
  --ink: #19191b;
  --muted: #606066;
  --border: #19191b;
  --hairline: #19191b22;
  --shadow-ink: #19191b;

  --accent: #ffd23f;
  --accent-fg: #19191b;
  --focus: #ffd23f99;

  --green: #6ee7a0;
  --info: #5cc8ff;
  --warning: #ffad4d;
  --pink: #ff9fb2;
  --coral: #ff7a6b;
  --violet: #c4b5fd;
  --stone: #c8c8c3;

  /* Strict corner-radius grammar */
  --r-room: 12px;   /* containers: canvas, rooms, folder windows, dialogs, drawers */
  --r-card: 8px;    /* content cards, mini-cards, folder tiles, popover menus */
  --r-ctl: 5px;     /* tactile controls: topbar, buttons, inputs, room titles, chips, switches */
  --r-tag: 4px;     /* tiny metadata tags, tier labels, counts */

  --bw: 1.5px;
  --shadow: 3px 3px 0 0 var(--shadow-ink);
  --shadow-sm: 2px 2px 0 0 var(--shadow-ink);
  --shadow-up: 5px 5px 0 0 var(--shadow-ink);
  --spring: cubic-bezier(0.34, 1.56, 0.64, 1);

  --sans: "Bricolage Grotesque", system-ui, -apple-system, sans-serif;
  --mono: "JetBrains Mono", ui-monospace, monospace;
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --canvas: #141417;
    --dots: #ffffff14;
    --surface: #1e1e23;
    --raised: #27272e;
    --tint: #2f2a19;
    --ink: #f4f4ef;
    --muted: #a1a1aa;
    --border: #3c3c46;
    --hairline: #ffffff1c;
    --shadow-ink: #070709;
    --green: #4ade80;
    --pink: #ff8aa3;
    --violet: #b79eff;
    --stone: #52525b;
  }
}

[data-theme="dark"] {
  color-scheme: dark;
  --canvas: #141417;
  --dots: #ffffff14;
  --surface: #1e1e23;
  --raised: #27272e;
  --tint: #2f2a19;
  --ink: #f4f4ef;
  --muted: #a1a1aa;
  --border: #3c3c46;
  --hairline: #ffffff1c;
  --shadow-ink: #070709;
  --green: #4ade80;
  --pink: #ff8aa3;
  --violet: #b79eff;
  --stone: #52525b;
}
```

## 2. Core Visual Rules

- **Strict radius grammar:** `12px` rooms/dialogs/drawers, `8px` cards/menus, `5px` buttons/inputs/switches/chips, `4px` tags. **`50%` ONLY for tiny geometric points** (status LEDs and corner resize knobs).
- **Borders & hard shadows:** `var(--bw) solid var(--border)` on every surface and control. Hard offset shadows only (`--shadow`, `--shadow-sm`, `--shadow-up`), never blurred. One shadow per stack (inner surface casts the shadow).
- **Canvas:** Radial dots pattern (`1.2px` dots on `18px` grid) over `--canvas`.
- **Private room & bloom:** The `Private` room is flush with a dashed border and no direct Room Wires. It still inherits Wires from the top Room `kitshn`. Cards inside `Private` render muted/grayscale and bloom to full color as soon as they gain a Wire. A Wire of `everyone` (anyone on the internet) is an ordinary Wire shown in green (`.chip.everyone`), with a coral `.everyone-danger` line when it gives more than `view` or sits on the Room `kitshn`.
- **Selection & primary action:** Yellow `--accent` (`#ffd23f`) with dark `--accent-fg` (`#19191b`) in both light and dark modes. Danger actions use `--coral` with `#19191b` text.
- **Typography:** The root uses 112.5% of the browser default (normally 18px). `--sans` (`Bricolage Grotesque`), weight `800` for headings (`letter-spacing: -0.02em`), weight `700` for buttons, uppercase `0.68rem` weight `800` `--muted` for section labels, `--mono` for IDs, URLs, commands, and logs.
- **Passkey at once:** a click that needs a passkey asks for it right away, with no page or button in between. Open another website only from a click, so the browser does not block it.
- **Tactile press & motion:** Buttons lift `translate(-1px, -1px)` on hover and press `translate(2px, 2px)` with `box-shadow: none` on active (`150ms var(--spring)`). `src/lib/press.ts` also plays each press of a `button` or `a.btn` to its end, down and up with a small tilt, so a quick tap shows too. **No continuous animations** (no spinners, pulses, or shimmer — show live status with text or LED/tag color). Respect `prefers-reduced-motion`.
- **No native browser UI:** Never use `title` tooltips, native `<select>`, or unstyled checkboxes/switches/date pickers. Use shared React primitives with custom tooltips (300ms hover / instant keyboard focus, portal-positioned so overflow never clips).

## 3. Standard React 19 Primitives

Every view imports shared components from `packages/ui/src/primitives/` — never re-invent one-off controls:

- **`Button`:** Tactile `.btn` (`primary`, `danger`, `sm`, `icon`, `aria-pressed` toggle state).
- **`Segmented`:** `.seg` with `aria-pressed` active pill in `--accent` + `--shadow-sm`.
- **`Switch` / `Checkbox`:** Native `<input>` with `appearance: none`, `--r-ctl` track, spring knob, full `<label>` hit target.
- **`Field`:** `.field` with `--focus` ring and `aria-invalid` error tint.
- **`Menu`:** `.menu` popover (`--r-card`, `--shadow-sm`), keyboard arrow nav, Escape to close, opens on right-click, `⋯`, or touch long-press. On a map card a touch long-press selects instead, so the map drops the `contextmenu` of that press and the card menu stays on `⋯`.
- **`Dialog` & `OverlayPanel`:** `--r-room`, `--shadow`, flat `#0006` scrim (no backdrop blur). A `Dialog` stays open while its change is on its way: `postOp` tells it (`dialogSends`), so it needs no `disabled` on Cancel. Pass `busy` only for other work, such as reading a file. Overlay panels float over the map with title, Enlarge, and Close.
- **`NextStepNote`** (`panels/NextStep.tsx`)**:** what a refusal says about the way out (`needs`), with one button that makes its `call`, or a link without one. Show it wherever a refusal can carry `needs` (`needsOf`), and never the name of an operation in a text for a person.
- **`ProblemMark`** (`views/Problems.tsx`)**:** the small "!" beside anything that is wrong, with the note of what to do. Give it a `cardId` or an `issue`. A view draws the same sign (`primitives/ProblemSign.tsx`) where `advice` of a card is there, and asks for `what-to-do`. `viewAdvice` makes that plain data and names no person in it. The advice stands on the `Issue` in `views/health.ts`, and each kind needs one to three steps. A command must be one that kitshn has today, with the card in it, and never one that deletes something.
- **`Tooltip`:** Portal-rendered card (`--r-ctl`, `--shadow-sm`), `aria-describedby`, one short sentence. Never put required info only in a tooltip. Note: `Tooltip` renders a hidden `<span role="tooltip">` right after `.tip-anchor`, which breaks CSS `+` adjacent-sibling selectors — use `~` or a wrapper class instead.
- **`Tag` / `Dot`:** `--r-tag` uppercase metadata chip; `6px` `50%` status LED (`--green` online, `--coral` offline/stopped, `--warning` unknown).

## 4. Mobile & `/ask/<askId>` Rules

- **Map on mobile:** Top-aligned room-snap with thumb-reachable controls. A phone opens the List first (`isPhoneDevice`, by the kind of device and not by the width). A computer opens the Map.
- **Standalone approval** keeps `ask.html` separate from the map and `effect`, including lazy imports. Render the Worker's review and access changes directly. The embedded Inbox uses the map's pending queue and socket. An answer stays pending until confirmed. Show which grants remain after revocation.
- **One decision screen:** every request, on the page, in the Inbox, on the map and in the desktop tray, goes through `Decision.tsx`. A new kind supplies its sentence, pills and lines, never its own buttons. `consequences.ts` puts each line that the Worker marks `final`, `public` or `decides` in `musts`, where it never folds, does not depend on the title and Approve waits for it. A `detail` line stands in Details only. Never derive a meaning from the text of a line. If a meaning is missing, add it to `after` of the operation, and for an input to `shows`. Keep the lifetime of the access (a pill) apart from the lifetime of the approval (the bar). Buttons that replace others rest first. Add a sample to `demo-kinds.ts`, `demo-calls.ts` (checked against the Worker by `ask-demo.test.ts`) or `demo-requests.ts` and its id to `scripts/overflow.ts`, which proves the first screen at 390×844 and 1280×800.
- **Check cold loads** after a production UI build with `pnpm --filter @kitshn/ui exec node scripts/approval-performance.ts`. The Playwright check includes vendor chunks, styles, data and the socket. It measures time to read the effects and make a decision and checks completion on constrained mobile and desktop. Keep map-only helpers and styles in the map.

## 5. Views of the Rooms

- **Every view knows only the contract:** `ViewProps` of `packages/core/src/view-contract.ts`, so `state` in and `ask` out, all of it plain data that `structuredClone` takes. The Map (`src/rooms/RoomsMap.tsx`) and the List (`src/map-views`) are views like the one that a card brings, and neither imports from the other. No request, field or check names a view.
- **What acts lives in the frame** (`map-views/frame.tsx`): menus, dialogs, moves, sharing, drops from outside, passkeys and Undo. If a view needs more, add a field or a request to the contract, and every view has it. A request gets its name in `VIEW_REQUESTS`, or it does not compile.
- **The frame checks at the moment of the change** (`refusalOf` in `map-views/rights.ts`), also for what somebody chooses in a menu or a dialog. Such a choice is a request too, so send it through `ask`. `cutFor` in `map-views/cut.ts` is the one place that decides what a view may read.
- **A tile that a view shares with the panels reads the state of the view** (`Given` in `map-views/given.tsx`). A context of the page or `useUiPrefs` inside a view goes around the contract.
- **The lens and the commands of the page** (Fit, Arrange) go to the open view, which says what it `knows`. For a view that does not know one, the page says so. It never opens another view for it.
- **One source for how a card is:** `cardLevels` in `rooms/card-level.ts` makes the level and the words from what Health says, for the LEDs of the Map, for the Placement lens and for every other view. Add a new problem to `views/health.ts`, never to a tile. Red means "Fix now", orange means "Can wait". A hollow dot means off. No dot where nothing watches the card. A `line` never names another card or a person.
- **The List is one Tab stop:** the line where somebody was last, with the buttons in it. The arrow keys go from line to line. Everything stays a real button in a list, so a screen reader finds all of it.
- **Scroll inside the view only** (`reveal` in `ListView.tsx`). `scrollIntoView` also moves the page and pushes the topbar off a phone.
- **Check the List** with `pnpm --filter @kitshn/ui overflow --only list`. The Map checks set `roomsView: "map"`, because a phone shows the List first.
- **A message about a change carries its own Undo** (`undoable` in `store.ts`) and leaves after ten seconds. A refusal stays until somebody closes it.

## 6. Map Rules

- **Map text shows at 11 px or more on the screen at every zoom.** Set each font size in `.world` as `max(<size>, var(--text-min))`. `rooms/lod.ts` holds the fixed zoom steps. `[data-lod~="3"]` in `rooms.css` applies at step 3 and further out. A tile drops its address first, then its status text, then its tags, and the LED stays. Room titles always stay text. Run `pnpm --filter @kitshn/ui overflow --only map` after a change to a tile: it zooms out over both demo maps and checks text sizes and overlaps.
- **Never remove Overview mode. The owner decided on it.** Below the zoom of the setting "Overview mode below", names of cards turn into lines. Restyle the lines if that helps. Keep one line for each word, where the word stood, so nothing moves at the threshold. Size the inside of a tile with `--tile-text` and `[data-tile-lod~="N"]`, which stop at the step of the threshold. Keep the name in the accessibility tree and show it on hover and keyboard focus. On a phone, lines also need a zoom further out than its view of the Room that the pager names (`phoneOverviewBelow`), because it shows a big Room at a small zoom.
- **Keep a pan cheap.** Change the zoom step only when a zoom ends. Avoid a clip (`overflow: hidden`) for each word and a new layer for each tile: each costs time on every frame. Compare two builds with `scripts/map-readable.ts --only timing --against <dist>`.
- **Placed Rooms stay where a person put them.** Only `Arrange Rooms` moves them, with Undo. Rooms that nobody placed flow at the width that gives the largest Fit.

- **Passive site previews never download:** a locked `SitePreview` frame never gets `allow-downloads`. Only a frame that the viewer unlocked (double-click or `Interact`) gets it. `site-meta` marks a binary or attachment response as not frameable (for a `file` card, from the R2 object type), so the card shows its summary and no frame. **Reason:** a click on a card must never start a file download.
- **Never draw the `kitshn` top Room on the map:** show its inherited Wires as `via kitshn` chips in the Access Matrix instead.
- **One diff view for a change of access:** every view that shows who gains or loses access through a change uses `rooms/MatrixDiff.tsx`. Do not build a second diff view.
- **Drag motion is spring physics:** a dragged card, Folder or Room moves and tilts through `rooms/physics.ts`, which writes `transform` (`.ghost.lift`, `.ghost-stack`) and `--tilt` (`.room.moving`) on animation frames. Never set those from JSX, or give them a CSS transition or keyframes: React would overwrite the frame loop and CSS would lag behind it.
- **Show pending changes.** Use a `PendingAction` for a move, creation, deletion, rename, placement or access change. Keep the ghost, mark or connector until the Worker confirms the change. A cancelled passkey must leave the original map in place.
- **Create a Room or Folder in one command.** Send the cards, source Rooms and Wire changes through `organize.createRoomAndMove`. Keep one request ID across retries. Leave permission checks, commit and Undo to the Worker.
- **A drop saves its slot only once its move lands, against the room as it shows then:** a card or Folder dropped in another Room sends its slots with the request, and the frame saves them once the move landed (`landTiles` in `map-views/tiles.ts`) on the places of the last render, never those captured at the drop.
- **No state sync in effects of `useRooms`:** an effect that calls `setActions` (or any setter) whenever the snapshot changes made the join test of `controls.test.tsx` (fake `setTimeout`) hang and ran the worker out of memory. Update derived state where the snapshot loads (`pruneLanded` in `rooms/store.ts`).
- **Portaled overlays & map drag handlers:** React drag events bubble through portals to the handlers of the frame (`outside-drop.tsx`), and `elementsFromPoint` sees through open menus and dialogs. Guard map-level drop/drag handlers with `event.target instanceof Node && event.currentTarget.contains(event.target)`.
- **Drafts and reloads:** An open tab reloads itself for a new version (`src/lib/reload.ts`). Every reason to reload goes through that file and shows in `ReloadPrompt`. A form outside a `Dialog`, an upload or a running batch calls `useDraftHold(draft, saved)`, `useHold(active)` or `holdWhile(promise)`, so the reload waits. A read that a timer or a live event starts goes through `whenVisible` (`src/lib/visible.ts`), so a hidden tab requests nothing.

## 7. Done Checklist

- [ ] Strict radius grammar respected (`12px` / `8px` / `5px` / `4px`; `50%` only for LEDs & resize knobs).
- [ ] Zero native `title` tooltips, `<select>`, or unstyled form controls.
- [ ] Light and dark modes both pass WCAG AA (4.5:1) contrast on every text/fill pair.
- [ ] Keyboard navigation and `:focus-visible` ring work on every interactive element.
- [ ] Zero continuous animations; progress renders as text or status color.
- [ ] Verified in Playwright (desktop + mobile, light + dark): run `pnpm --filter @kitshn/ui capture` and `pnpm --filter @kitshn/ui overflow`, or drive `pnpm --filter @kitshn/ui dev` with `?demo=1` for a state that the scripts do not cover.
