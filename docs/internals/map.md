# Map

The map is the main view. The `kitshn-ui` skill is the UI standard, and the UI code and its captures are the record of the layout. This file holds the map rules that code still cites (K-5xx).

## Rules

- **K-520** A card shows its site live in a sandboxed frame, under a click shield: a click opens the card, and a double-click or "Interact" hands the pointer to the site. The frame gets `allow-scripts allow-same-origin allow-forms` and popups, which is safe only because each app has its own origin. It never navigates the kitshn window, and it downloads nothing until it is unlocked.
- **K-524** A machine card shows the icon of its system (macOS, Linux or Windows), which kitshn reads from the `os` of the daemon status. Without a known system, it shows the icon of a machine.

## kitshn 2 rules that v3 still cites

These rules describe kitshn 2. v3 does not follow them. They stay because something still cites them: a kitshn 2 procedure in `docs/operations/`, `docs/user/passes.md`, or a field that v3 carries over from kitshn 2.

