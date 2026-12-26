import kitshn from "/_kitshn/sdk.js";
import { COLORS, SIZE, replay, settings } from "./pattern.js";

const $ = (selector) => document.querySelector(selector);
const doc = kitshn.state({ debounceMs: 150 });
const strokes = kitshn.collection("strokes");

let me = { signedIn: false, canUse: false };
let current = { value: null };
let rows = [];
let color = "coral";
let connections = 0;

// The rows of one canvas, oldest first, in pages of 200.
async function readStrokes(epoch) {
  const all = [];
  let cursor;
  do {
    const page = await strokes.list({ where: { epoch }, sort: "createdAt", dir: "asc", limit: 200, cursor });
    all.push(...page.rows);
    cursor = page.cursor ?? undefined;
  } while (cursor);
  return all;
}

let reading = null;
let again = false;
// One read at a time; a change during a read reads once more after it.
async function refresh() {
  if (reading) {
    again = true;
    return reading;
  }
  reading = (async () => {
    do {
      again = false;
      rows = await readStrokes(settings(current.value).epoch);
    } while (again);
    reading = null;
    render();
  })().catch((error) => {
    reading = null;
    $("#status").textContent = `Could not read the strokes (${error.status ?? error.message}).`;
  });
  return reading;
}

function short(principalId) {
  if (principalId === null) return "a guest";
  if (principalId === me.principalId) return "you";
  return principalId.length > 14 ? principalId.slice(0, 12) + "…" : principalId;
}

function renderPalette() {
  const palette = $("#palette");
  for (const [name, hex] of Object.entries(COLORS)) {
    const label = document.createElement("label");
    label.className = "swatch";
    label.style.setProperty("--swatch", hex ?? "var(--paper)");
    const input = Object.assign(document.createElement("input"), {
      type: "radio",
      name: "color",
      value: name,
    });
    input.checked = name === color;
    input.onchange = () => (color = name);
    label.append(input, document.createTextNode(name));
    palette.append(label);
  }
}

function renderGrid(grid) {
  const box = $("#grid");
  if (box.childElementCount === 0) {
    for (let y = 0; y < SIZE; y++)
      for (let x = 0; x < SIZE; x++) {
        const cell = Object.assign(document.createElement("button"), { type: "button", className: "cell" });
        cell.dataset.x = String(x);
        cell.dataset.y = String(y);
        cell.onclick = () => paint(x, y);
        box.append(cell);
      }
  }
  for (const cell of box.children) {
    const fill = grid[Number(cell.dataset.y)][Number(cell.dataset.x)];
    cell.style.background = fill ?? "";
    const name = Object.keys(COLORS).find((key) => COLORS[key] === fill) ?? "paper";
    cell.setAttribute("aria-label", `Cell ${cell.dataset.x}, ${cell.dataset.y}: ${name}`);
    cell.disabled = !me.canUse;
  }
}

function renderWallpaper(grid, repeat) {
  const wall = $("#wallpaper");
  const tile = grid
    .flat()
    .map((fill) => `<i style="background:${fill ?? "var(--paper)"}"></i>`)
    .join("");
  wall.style.setProperty("--repeat", String(repeat));
  wall.innerHTML = Array(repeat * repeat)
    .fill(`<div class="tile">${tile}</div>`)
    .join("");
}

function render() {
  const set = settings(current.value);
  const { grid, ignored } = replay(rows, current.value);
  $("#title").textContent = set.title;
  document.title = set.title;
  renderGrid(grid);
  renderWallpaper(grid, set.repeat);
  const form = $("#design");
  if (document.activeElement !== form.title) form.title.value = set.title;
  form.symmetry.value = set.symmetry;
  form.repeat.value = String(set.repeat);
  form.repeatOut.value = String(set.repeat);
  for (const field of [form.title, form.symmetry, form.repeat, $("#fresh")]) field.disabled = !me.canUse;
  $("#log").replaceChildren(
    ...rows
      .slice(-6)
      .reverse()
      .map((row) => {
        const item = document.createElement("li");
        item.textContent = `${short(row.createdBy)}: ${row.data.color} at ${row.data.x}, ${row.data.y}`;
        return item;
      }),
  );
  $("#ignored").textContent = ignored.length
    ? `${ignored.length} stroke${ignored.length === 1 ? "" : "s"} broke a rule and count for nothing (${ignored.at(-1).reason}).`
    : "";
  const mine = rows.findLast((row) => me.principalId && row.createdBy === me.principalId);
  $("#undo").disabled = !me.canUse || mine === undefined;
}

async function paint(x, y) {
  if (!me.canUse) return;
  try {
    await strokes.add({ x, y, color, epoch: settings(current.value).epoch });
  } catch (error) {
    $("#status").textContent = `That stroke was refused (${error.status ?? error.message}).`;
  }
}

function signIn() {
  // A sign-in page refuses to open in a frame, so a framed page signs in in its own tab and reloads after.
  if (window.top !== window) {
    window.open(
      location.origin + "/_kitshn/login?next=" + encodeURIComponent(location.pathname),
      "_blank",
      "noopener",
    );
    $("#status").textContent = "Sign in in the new tab, then reload this card.";
  } else kitshn.login();
}

async function start() {
  $("#host").textContent = location.host;
  renderPalette();
  me = await kitshn.me();
  const who = $("#who");
  if (!me.signedIn) {
    const button = Object.assign(document.createElement("button"), {
      type: "button",
      textContent: "Sign in to paint",
    });
    button.onclick = signIn;
    who.replaceChildren("You are watching. ", button);
  } else
    who.textContent = me.canUse
      ? `You paint as ${me.name ?? me.principalId}.`
      : `${me.name ?? me.principalId} may watch, not paint.`;

  const form = $("#design");
  form.title.onchange = () => doc.patch({ title: form.title.value });
  form.symmetry.onchange = () => doc.patch({ symmetry: form.symmetry.value });
  form.repeat.oninput = () => {
    form.repeatOut.value = form.repeat.value;
    doc.patch({ repeat: Number(form.repeat.value) });
  };
  $("#fresh").onclick = () => doc.patch({ epoch: settings(current.value).epoch + 1 });
  $("#undo").onclick = async () => {
    const mine = rows.findLast((row) => row.createdBy === me.principalId);
    if (mine) await strokes.delete(mine.id, { ifRevision: mine.revision }).catch(() => refresh());
  };

  kitshn.onPresence(({ members, anonymous }) => {
    $("#here").replaceChildren(
      ...members.map((member) => Object.assign(document.createElement("li"), { textContent: member.name })),
      ...(anonymous
        ? [Object.assign(document.createElement("li"), { textContent: `${anonymous} guest(s)` })]
        : []),
    );
  });
  doc.subscribe((entry) => {
    const epoch = settings(current.value).epoch;
    current = entry;
    if (settings(entry.value).epoch !== epoch) refresh();
    else render();
  });
  strokes.subscribe((message) => {
    if (message.type === "connected") {
      connections++;
      $("#status").textContent = connections === 1 ? "Live" : `Live again (reconnected ${connections - 1}×)`;
    }
    refresh();
  });
  render();
}

start().catch((error) => {
  $("#status").textContent = `This page could not start (${error.status ?? error.message}).`;
});
