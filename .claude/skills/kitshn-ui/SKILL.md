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
  --muted: #6b6b70;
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
- **Private room & bloom:** The `Private` room is flush with a dashed border and 0 wires. Cards inside `Private` render muted/grayscale and bloom to full color as soon as they gain a Wire. A Wire of `everyone` (anyone on the internet) is an ordinary Wire shown in green (`.chip.everyone`), with a coral `.everyone-danger` line when it gives more than `view` or sits on the Room `kitshn`.
- **Selection & primary action:** Yellow `--accent` (`#ffd23f`) with dark `--accent-fg` (`#19191b`) in both light and dark modes. Danger actions use `--coral` with `#19191b` text.
- **Typography:** `--sans` (`Bricolage Grotesque`), weight `800` for headings (`letter-spacing: -0.02em`), weight `700` for buttons, uppercase `0.68rem` weight `800` `--muted` for section labels, `--mono` for IDs, URLs, commands, and logs.
- **Tactile press & motion:** Buttons lift `translate(-1px, -1px)` on hover and press `translate(2px, 2px)` with `box-shadow: none` on active (`150ms var(--spring)`). **No continuous animations** (no spinners, pulses, or shimmer — show live status with text or LED/tag color). Respect `prefers-reduced-motion`.
- **No native browser UI:** Never use `title` tooltips, native `<select>`, or unstyled checkboxes/switches/date pickers. Use shared React primitives with custom tooltips (300ms hover / instant keyboard focus, portal-positioned so overflow never clips).

## 3. Standard React 19 Primitives

Every view imports shared components from `packages/ui/src/primitives/` — never re-invent one-off controls:

- **`Button`:** Tactile `.btn` (`primary`, `danger`, `sm`, `icon`, `aria-pressed` toggle state).
- **`Segmented`:** `.seg` with `aria-pressed` active pill in `--accent` + `--shadow-sm`.
- **`Switch` / `Checkbox`:** Native `<input>` with `appearance: none`, `--r-ctl` track, spring knob, full `<label>` hit target.
- **`Field`:** `.field` with `--focus` ring and `aria-invalid` error tint.
- **`Menu`:** `.menu` popover (`--r-card`, `--shadow-sm`), keyboard arrow nav, Escape to close, opens on right-click, `⋯`, or touch long-press. On a map card a touch long-press selects instead, so the map drops the `contextmenu` of that press and the card menu stays on `⋯`.
- **`Dialog` & `OverlayPanel`:** `--r-room`, `--shadow`, flat `#0006` scrim (no backdrop blur). Overlay panels float over the map with title, Enlarge, and Close.
- **`Tooltip`:** Portal-rendered card (`--r-ctl`, `--shadow-sm`), `aria-describedby`, one short sentence. Never put required info only in a tooltip. Note: `Tooltip` renders a hidden `<span role="tooltip">` right after `.tip-anchor`, which breaks CSS `+` adjacent-sibling selectors — use `~` or a wrapper class instead.
- **`Tag` / `Dot`:** `--r-tag` uppercase metadata chip; `6px` `50%` status LED (`--green` online, `--coral` offline/stopped, `--warning` unknown).

## 4. Mobile & `/ask/<askId>` Rules

- **Map on mobile:** Top-aligned room-snap with thumb-reachable controls.
- **Standalone Approval route (`/ask/<askId>`):** Separate Vite entry point (`ask.html`, <= 15 KB gzip route-own code; React 19 sits in the shared `vendor` chunk) that never imports the map canvas and loads only `tokens.css`, `primitives.css` and `ask.css`. A plain Ask must fit one phone screen: header (`ASK 1 OF N`, status pill, `Map ↗`), caller → target + command block, Duration strip (`Once`, `15m`, `1h`, `24h`, `∞`), Scope strip (`This card` / `Whole Room`, `This op` / `Full level`), live 1-line Wire preview, and sticky bottom bar (`Deny` 35% / `Approve · <duration>` 65%). The move diff (`MoveDiff.tsx`) and the first-deploy form (`DeployAsk`, which has no Duration strip) load as lazy chunks of `ask-main.tsx` with `controls.css`, so they stay outside the budget.
- **Shared modules count against the `/ask` budget with every export that the map uses:** keep a map-only helper out of a module that `/ask` imports (`lib/plugin-op.ts` beside `lib/op.ts`, `core/src/levels.ts` beside `model.ts`). The primitives that `/ask` renders (`Button`, `Toast`, `Dot`, `Segmented`, `Tag`) and `lib/login-prompt.tsx` skip the React Compiler (`vite.config.ts`).
- **Shared CSS counts against the `/ask` budget:** put map-only CSS in `app/app.css` or next to its map component, not in `styles/primitives.css` (see `.claude/skills/kitshn-pr-flow/SKILL.md` for the `bundle-guard.ts` rule and local build check).
- **Do not dynamically import map panels that use shared primitives:** lazy-loading a map component that imports `Tag` or `lib/kernel.ts` forces Vite to split them out of the `/ask` chunk, adding ~0.5 KB gzip and risking the 15.0 KB budget. Keep map panels statically imported with the map.

## 5. Map Rules

- **Passive site previews never download:** a locked `SitePreview` frame never gets `allow-downloads`. Only a frame that the viewer unlocked (double-click or `Interact`) gets it. `site-meta` marks a binary or attachment response as not frameable (for a `file` card, from the R2 object type), so the card shows its summary and no frame. **Reason:** a click on a card must never start a file download.
- **Never draw the `kitshn` top Room on the map:** show its inherited Wires as `via kitshn` chips in the Access Matrix instead.
- **One diff view for a change of access:** every view that shows who gains or loses access through a change uses `rooms/MatrixDiff.tsx`. Do not build a second diff view.
- **Drag motion is spring physics:** a dragged card, Folder or Room moves and tilts through `rooms/physics.ts`, which writes `transform` (`.ghost.lift`, `.ghost-stack`) and `--tilt` (`.room.moving`) on animation frames. Never set those from JSX, or give them a CSS transition or keyframes: React would overwrite the frame loop and CSS would lag behind it.
- **Pending, never optimistic, for a change that a passkey or an Ask can stop:** a move, create, delete, rename, place or access change is a `PendingAction` of `rooms/store.ts` (`rooms/pending-actions.ts`), drawn as a ghost, a mark or a connector until the Worker answers. A change of several ops (a new Folder and its card moves) runs through `store.trackAction`, so the map shows one action with no gap between the ops. Never add such an op to the `useOptimistic` path: it teleports and then snaps back when the passkey is cancelled.
- **A flow that makes a Room first checks every step before `room.create`:** `newRoomGate` and `newRoomRefusal` of `rooms/batch.ts` refuse a step that would be denied or wait for an Ask, and a passkey step sends the whole flow through the passkey app from its first call, so a dismissed passkey stops it before the Room exists. Else a refused move leaves an empty Folder or Room behind.
- **A drop saves its slot only once its move lands, against the room as it shows then:** a card or Folder dropped in another Room saves the layout in `onLanded` / `onCommit` through `rebaseSlot` (`rooms/drop.ts`) on the grids of the last render, never the grids captured at the drop.
- **No state sync in effects of `useRooms`:** an effect that calls `setActions` (or any setter) whenever the snapshot changes made the join test of `controls.test.tsx` (fake `setTimeout`) hang and ran the worker out of memory. Update derived state where the snapshot loads (`pruneLanded` in `rooms/store.ts`).
- **Portaled overlays & map drag handlers:** React drag events bubble through portals to ancestor map handlers (`RoomsMap`), and `elementsFromPoint` sees through open menus and dialogs. Guard map-level drop/drag handlers with `event.target instanceof Node && event.currentTarget.contains(event.target)`.

## 6. Done Checklist

- [ ] Strict radius grammar respected (`12px` / `8px` / `5px` / `4px`; `50%` only for LEDs & resize knobs).
- [ ] Zero native `title` tooltips, `<select>`, or unstyled form controls.
- [ ] Light and dark modes both pass WCAG AA (4.5:1) contrast on every text/fill pair.
- [ ] Keyboard navigation and `:focus-visible` ring work on every interactive element.
- [ ] Zero continuous animations; progress renders as text or status color.
- [ ] Verified in Playwright (desktop + mobile, light + dark): run `pnpm --filter @kitshn/ui capture` and `pnpm --filter @kitshn/ui overflow`, or drive `pnpm --filter @kitshn/ui dev` with `?demo=1` for a state that the scripts do not cover.
