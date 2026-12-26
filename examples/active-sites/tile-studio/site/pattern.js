// The rules of Tile Studio, shared by the page, the tests and anyone who reads the README.
// The pattern is never stored: every reader replays the same strokes under the same settings.

export const SIZE = 8;

/** The colors a stroke may name. `paper` erases a cell. */
export const COLORS = {
  ink: "#1d1b16",
  sun: "#ffd23f",
  coral: "#ff6b5b",
  sea: "#3a86ff",
  leaf: "#2bb673",
  paper: null,
};

export const SYMMETRIES = ["none", "mirror", "quad"];

export const DEFAULTS = { title: "Tile Studio", symmetry: "none", repeat: 3, epoch: 0 };

/** The settings of the state document, with each missing or wrong field replaced by its default. */
export function settings(doc) {
  const value = doc && typeof doc === "object" ? doc : {};
  const title =
    typeof value.title === "string" && value.title.trim() !== ""
      ? value.title.trim().slice(0, 60)
      : DEFAULTS.title;
  const symmetry = SYMMETRIES.includes(value.symmetry) ? value.symmetry : DEFAULTS.symmetry;
  const repeat =
    Number.isInteger(value.repeat) && value.repeat >= 1 && value.repeat <= 4 ? value.repeat : DEFAULTS.repeat;
  const epoch = Number.isInteger(value.epoch) && value.epoch >= 0 ? value.epoch : DEFAULTS.epoch;
  return { title, symmetry, repeat, epoch };
}

/** Why a stroke does not count, or null. Row shapes check types; these are the rules of the game. */
export function strokeProblem(data) {
  if (!Number.isInteger(data.x) || data.x < 0 || data.x >= SIZE)
    return `x is a whole number from 0 to ${SIZE - 1}`;
  if (!Number.isInteger(data.y) || data.y < 0 || data.y >= SIZE)
    return `y is a whole number from 0 to ${SIZE - 1}`;
  if (!Object.hasOwn(COLORS, data.color)) return `color is one of ${Object.keys(COLORS).join(", ")}`;
  return null;
}

/** The cells that one stroke at (x, y) paints under a symmetry. */
export function cellsFor(x, y, symmetry) {
  const last = SIZE - 1;
  const cells = [[x, y]];
  if (symmetry === "mirror" || symmetry === "quad") cells.push([last - x, y]);
  if (symmetry === "quad") cells.push([x, last - y], [last - x, last - y]);
  return cells;
}

/**
 * Replays the strokes of the current canvas, oldest first. A stroke of an earlier canvas (epoch) is left out; a
 * stroke that breaks a rule is listed in `ignored` with its reason, so a wrong call from anyone stays visible.
 */
export function replay(rows, doc) {
  const { symmetry, epoch } = settings(doc);
  const grid = Array.from({ length: SIZE }, () => Array(SIZE).fill(null));
  const ignored = [];
  let applied = 0;
  const ordered = [...rows].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  for (const row of ordered) {
    if (row.data.epoch !== epoch) continue;
    const problem = strokeProblem(row.data);
    if (problem !== null) {
      ignored.push({ id: row.id, reason: problem });
      continue;
    }
    for (const [x, y] of cellsFor(row.data.x, row.data.y, symmetry)) grid[y][x] = COLORS[row.data.color];
    applied++;
  }
  return { grid, applied, ignored };
}
