# Map

The map is the main view. The `kitshn-ui` skill is the UI standard, and the UI code and its captures are the record of the layout. This file holds the map rules that code still cites (K-5xx).

## Rules

- **K-520** A card shows its site live in a sandboxed frame, under a click shield: a click opens the card, and a double-click or "Interact" hands the pointer to the site. The frame gets `allow-scripts allow-same-origin allow-forms` and popups, which is safe only because each app has its own origin. It never navigates the kitshn window, and it downloads nothing until it is unlocked.
- **K-524** A machine card shows the icon of its system (macOS, Linux or Windows), which kitshn reads from the `os` of the daemon status. Without a known system, it shows the icon of a machine.

## kitshn 2 rules that v3 still cites

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: the importer (`packages/edge/src/v3/migrate/`), a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

- **K-508** Cards stack by group: the environments of one app, the pages of one thread, the files of one upload. A click opens a movable, resizable stack window over the map, and clicking outside closes it. A drag of a stack tile moves all its cards.
- **K-509** New cards with no circles arrive in the flush Private zone on the canvas, so they start private. Cards that a recipe places and files dropped onto a shared room (K-1101) land directly in that room's circles. A card dragged from Private uses the same drag, drop, refusals and Undo as any room card. A card dropped on Private leaves every circle and its stack.
- **K-518** Map state (places, memberships, shared room/card/stack layout in `map_layout`, circles, members, shares, stacks) lives in the kitshn database, never in Git (K-001). Layout rows in `map_layout` are purely visual and never read by Access or K-105.
- **K-521** The owner stacks cards by a drop on another card or with "Stack these". A stack holds two or more cards and may have a name. A card is in one stack at most. The cards of a stack share the same explicit circle memberships (K-204). A level override (K-205) and an end date (K-209) stay per card. When a stacked card's share ends, the card leaves its stack. Stacks by group (K-508) stay as they are.
