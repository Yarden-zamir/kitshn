import kitshn from "/_kitshn/sdk.js";
import { COLORS, SIZE, replay, settings } from "./pattern.js";

const $ = (selector) => document.querySelector(selector);
const doc = kitshn.state();
const strokes = kitshn.collection("strokes");
let me = { canUse: false };
let state = null;
let rows = [];
let color = "coral";
let reads = 0;

// Every stroke of the current canvas, oldest first. Only the newest read may render.
async function refresh() {
  const read = ++reads;
  const { epoch } = settings(state);
  const all = [];
  let cursor;
  do {
    const page = await strokes.list({ where: { epoch }, sort: "createdAt", dir: "asc", limit: 200, cursor });
    all.push(...page.rows);
    cursor = page.cursor ?? undefined;
  } while (cursor);
  if (read === reads) render((rows = all));
}

function render() {
  const set = settings(state);
  const { grid, ignored } = replay(rows, state);
  for (const cell of $("#grid").children) {
    const fill = grid[cell.dataset.y][cell.dataset.x];
    const name = Object.keys(COLORS).find((key) => COLORS[key] === fill) ?? "paper";
    cell.style.background = fill ?? "";
    cell.setAttribute("aria-label", `Cell ${cell.dataset.x}, ${cell.dataset.y}: ${name}`);
    cell.disabled = !me.canUse;
  }
  const tile = grid
    .flat()
    .map((fill) => `<i style="background:${fill ?? "transparent"}"></i>`)
    .join("");
  $("#wallpaper").style.setProperty("--repeat", set.repeat);
  $("#wallpaper").innerHTML = `<div class="tile">${tile}</div>`.repeat(set.repeat * set.repeat);
  const form = $("#design");
  form.symmetry.value = set.symmetry;
  form.repeat.value = set.repeat;
  for (const field of form.elements) field.disabled = !me.canUse;
  $("#ignored").textContent = ignored.length
    ? `${ignored.length} stroke(s) broke a rule and paint nothing: ${ignored.at(-1).reason}.`
    : "";
}

function signIn() {
  // Login pages refuse frames: a framed page signs in in a tab of its own, then reloads.
  if (window.top === window) return kitshn.login();
  window.open(`/_kitshn/login?next=${encodeURIComponent(location.pathname)}`, "_blank");
  $("#status").textContent = "Sign in in the new tab, then reload.";
}

for (const [name, hex] of Object.entries(COLORS)) {
  const label = document.createElement("label");
  label.style.setProperty("--swatch", hex ?? "transparent");
  label.innerHTML = `<input type="radio" name="color" value="${name}" ${name === color ? "checked" : ""}> ${name}`;
  label.onchange = () => (color = name);
  $("#palette").append(label);
}
for (let y = 0; y < SIZE; y++)
  for (let x = 0; x < SIZE; x++) {
    const cell = Object.assign(document.createElement("button"), { type: "button" });
    Object.assign(cell.dataset, { x, y });
    cell.onclick = () =>
      strokes.add({ x, y, color, epoch: settings(state).epoch }).catch((error) => {
        $("#status").textContent = `That stroke was refused (${error.status}).`;
      });
    $("#grid").append(cell);
  }

const form = $("#design");
form.symmetry.onchange = () => doc.patch({ symmetry: form.symmetry.value });
form.repeat.onchange = () => doc.patch({ repeat: Number(form.repeat.value) });
form.fresh.onclick = () => doc.patch({ epoch: settings(state).epoch + 1 });

me = await kitshn.me();
if (!me.signedIn)
  $("#who").replaceChildren(
    "You are watching. ",
    Object.assign(document.createElement("button"), { textContent: "Sign in to paint", onclick: signIn }),
  );
else $("#who").textContent = me.canUse ? `You paint as ${me.name}.` : `${me.name} may watch, not paint.`;

kitshn.onPresence(({ members, anonymous }) => {
  $("#here").textContent = [
    ...members.map((member) => member.name),
    ...(anonymous ? [`${anonymous} guest(s)`] : []),
  ].join(", ");
});
doc.subscribe(({ value }) => {
  const canvas = settings(state).epoch;
  state = value;
  if (settings(value).epoch !== canvas) refresh();
  else render();
});
strokes.subscribe((message) => {
  if (message.type === "connected") $("#status").textContent = "Live";
  refresh();
});
