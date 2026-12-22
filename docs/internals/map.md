# Map

Map explains relationships and access. The [other views](../v3/architecture.md#62-react-19--vite-frontend) use the same graph and History. The [UI skill](../../.claude/skills/kitshn-ui/SKILL.md) covers interaction and visual checks.

## Sharing

- **sharing/visible-impact** A visible parent can contain hidden Cards. Restrict both sides of a Wire preview to the original viewer’s visible targets and grant sources. A reviewed share binds that projection, the viewer and the previous Wire so a new descendant or changed audience forces another review. The server rechecks authority independently. See the [visibility tests](../../packages/edge/src/v3/kernel/state-access.test.ts), [concurrency and approval tests](../../packages/edge/test/v3-kernel.test.ts) and [signed visitor checks](../../packages/edge/test/v3-active-site.test.ts).

## Room organization

- **organization/original-authority** A new Room or proposed Wire cannot authorize another part of the same change. Check every move, grant, promotion and Folder removal against the original graph. All pending requirements need a common approver. The [organization tests](../../packages/edge/test/v3-organize.test.ts) check stale sources, inherited grants, lockout, replay and one Undo.

The map previews the gesture. The [planner](../../packages/core/src/organize.ts) binds the selected Cards, source Rooms, inherited access, affected identities and matching direct Wires. The kernel applies `organize.createRoomAndMove` as one change. Reuse its request ID only for that same plan.

## Open tabs

- **map/open-tab-version** An open tab with an old UI calls ops that the Worker no longer has, and a reload at the wrong moment loses typed work. The build names its entry scripts in `/ui.json`. A tab compares them with its own when the Worker names another release, when its socket reconnects and when it comes into view. A tab socket that hibernates stays connected through a deploy. So the Durable Object sends `release.changed` once per release and tab after a wake, from the release in the socket attachment and with no row reads ([kernel test](../../packages/edge/test/v3-kernel.test.ts)). [One rule](../../packages/ui/src/lib/reload.ts) then reloads a tab that is hidden or untouched for two minutes, once per version, and gives everybody else a button. After an owner turns combined approvals on or off, the Worker refuses the reads of older tabs. Such a tab only gets the button, also when a newer version is live, because work that no form holds could still be unfinished. Each form, upload, batch or live output that a reload would lose holds the page with `useHold` or `useDraftHold`. The [reload tests](../../packages/ui/src/lib/reload.test.ts) check the rule and fail for a form that says nothing. The [browser check](../../packages/ui/scripts/tabs.ts) opens tabs against two builds.
- **map/hidden-tab-quiet** Each change used to make every open tab read the whole map, so forgotten tabs spent the free plan. A hidden tab collects the changes and reads once when it returns. It also stops reconnecting, and a dropped socket can miss any event, so a reconnect makes every kind of read due once. Send a read that a live event asks for through [`whenVisible`](../../packages/ui/src/lib/visible.ts). The [refresh tests](../../packages/ui/src/app/view-refresh.test.tsx) send 100 changes to a hidden tab.

## Rules

The brand returns to the map. A double-click on a card, Room or Folder name starts rename when permitted. Mouse clicks on these labels wait 400 ms to distinguish a double-click. Touch and keyboard actions stay immediate. The rest of a live preview keeps its own interaction gesture.

The [icon choice](../user/cards.md#change-a-card-icon) belongs to the card. On upgrade, explicit Type and Favicon layout choices move to cards with no icon. A `cap:<key>` choice follows that capability’s icon. The Worker checks that the card supplies it when selected. A missing provider falls back to the card default and keeps the reference. Automatic uses site metadata. The site’s own favicon takes precedence over existing deployment artwork in private R2 at `map-icons/<cardId>`. Only a site result qualifies as an explicit website favicon. Refresh or the six-hour cache expiry picks up source changes.

Uploads go through `card.stage_icon` into private SQLite storage. Only the selected version is readable, with card view access and no browser caching. `card.set_data` records the reference in History. Undo can restore a previous image. To bound storage, Kitshn allows 64 images per card and 512 per installation. At capacity it reclaims unreferenced drafts older than seven days. It refuses new uploads when current or historical images still fill the limit.

- **K-520** A card shows its site live in a sandboxed frame, under a click shield: a click opens the card, and a double-click or "Interact" hands the pointer to the site. The frame gets `allow-scripts allow-same-origin allow-forms` and popups, which is safe only because each app has its own origin. It never navigates the kitshn window, and it downloads nothing until it is unlocked.
- **K-524** A machine card shows the icon of its system (macOS, Linux or Windows), which kitshn reads from the `os` of the daemon status. Without a known system, it shows the icon of a machine.
