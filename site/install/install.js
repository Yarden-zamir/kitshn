// The install page: tick a step and it stays ticked on this device, the bar counts what is done, and the example page can be dragged into a Room. Plain script, no build, like the rest of the site.
const KEY = "kitshn.install.guided";
const boxes = [...document.querySelectorAll("[data-step]")];
const required = boxes.filter((box) => !("optional" in box.dataset));
const text = document.querySelector(".progress-text");
const bar = document.querySelector(".progress-bar i");

const load = () => {
  try {
    return new Set(JSON.parse(localStorage.getItem(KEY) ?? "[]"));
  } catch {
    return new Set();
  }
};
const done = load();

function paint() {
  for (const box of boxes) {
    box.checked = done.has(box.dataset.step);
    box.closest("li").classList.toggle("is-done", box.checked);
  }
  const count = required.filter((box) => box.checked).length;
  text.textContent = `${count} of ${required.length} checked`;
  bar.style.width = `${(count / required.length) * 100}%`;
}

function save() {
  try {
    localStorage.setItem(KEY, JSON.stringify([...done]));
  } catch {
    // A browser that keeps no storage still ticks the steps for this visit.
  }
  paint();
}

for (const box of boxes) {
  box.addEventListener("change", () => {
    if (box.checked) done.add(box.dataset.step);
    else done.delete(box.dataset.step);
    save();
  });
}
document.querySelector(".progress-reset").addEventListener("click", () => {
  done.clear();
  save();
});
paint();

if (/^Win/i.test(navigator.userAgentData?.platform || navigator.platform)) {
  document.getElementById("unix").open = false;
  document.getElementById("windows").open = true;
}

// Drag data must be ready synchronously. Browsers can discard File objects between origins.
const lunch = document.getElementById("lunch-file");
fetch(lunch.href, { redirect: "error" })
  .then((response) => (response.ok ? response.text() : ""))
  .then((html) => {
    if (!html.startsWith("<!doctype html>")) return;
    const data = "data:text/html;name=lunch.html;charset=utf-8," + encodeURIComponent(html);
    lunch.addEventListener("dragstart", (event) => {
      event.dataTransfer.clearData();
      event.dataTransfer.effectAllowed = "copy";
      event.dataTransfer.setData("text/plain", data);
    });
    lunch.draggable = true;
    lunch.textContent = "Drag to map or download lunch.html";
  })
  .catch(() => {}); // The normal download link still works.
