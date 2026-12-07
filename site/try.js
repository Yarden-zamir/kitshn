// The try-it map on the home page and on /enterprise/: a small picture of kitshn v3 sharing, in plain script like the
// rest of the site. It shares no code with the product and talks to nothing. Each card lives in exactly one Room. A
// Room holds Wires, and each Wire gives a group of people a level. Private is the flush Room with no Wire. The Everyone
// switch on each card gives it a view Wire for Everyone: anyone with the address, in whichever Room the card lives.
// The opening shows the whole way: add a site, which starts in Private, then drag it into the first Room.
(() => {
  const root = document.getElementById("try");
  if (!root) return;

  const PICTURES = {
    // The rack stays left of the Everyone switch in the top-right corner of the card.
    server: `<rect width="132" height="38" fill="#ffe6c7"/><rect x="8" y="19" width="116" height="16" rx="3" fill="#19191b"/><circle cx="18" cy="27" r="3.5" fill="#6ee7a0"/><circle cx="29" cy="27" r="3.5" fill="#ffd23f"/><path d="M44 23h70M44 27h70M44 31h70" stroke="#f4f4ef" stroke-width="2"/>`,
    me: `<rect width="132" height="64" fill="#fff7d1"/><circle cx="23" cy="22" r="12" fill="#ffd23f" stroke="#19191b" stroke-width="1.5"/><rect x="44" y="13" width="76" height="6" fill="#19191b"/><rect x="44" y="24" width="52" height="4" fill="#19191b66"/><rect x="11" y="44" width="110" height="12" rx="3" fill="#ff9fb2"/>`,
    trip: `<rect width="132" height="64" fill="#d9f1ff"/><path d="M14 50C42 10 72 60 118 14" fill="none" stroke="#19191b" stroke-width="2" stroke-dasharray="4 4"/><circle cx="14" cy="50" r="5" fill="#ff9fb2" stroke="#19191b" stroke-width="1.5"/><circle cx="118" cy="14" r="5" fill="#ffd23f" stroke="#19191b" stroke-width="1.5"/>`,
    habits: `<rect width="132" height="64" fill="#e4fbee"/>${[
      1, 1, 0, 1, 1, 1, 0, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1,
    ]
      .map(
        (done, i) =>
          `<rect x="${11 + (i % 7) * 16}" y="${9 + Math.floor(i / 7) * 16}" width="14" height="13" rx="2" fill="${done ? "#2fbf71" : "#19191b1a"}"/>`,
      )
      .join("")}`,
    notes: `<rect width="132" height="64" fill="#ffe3ea"/><rect x="12" y="11" width="70" height="7" fill="#19191b"/><rect x="12" y="25" width="108" height="4" fill="#19191b66"/><rect x="12" y="34" width="108" height="4" fill="#19191b66"/><rect x="12" y="43" width="72" height="4" fill="#19191b66"/>`,
    gallery: `<rect width="132" height="64" fill="#ece7ff"/><rect x="11" y="10" width="34" height="44" rx="3" fill="#ffd23f" stroke="#19191b" stroke-width="1.5"/><rect x="49" y="10" width="34" height="44" rx="3" fill="#5cc8ff" stroke="#19191b" stroke-width="1.5"/><rect x="87" y="10" width="34" height="44" rx="3" fill="#ff9fb2" stroke="#19191b" stroke-width="1.5"/>`,
  };
  const GLOBE = `<svg viewBox="0 0 16 16" width="9" height="9" aria-hidden="true"><circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M1.6 8h12.8M8 1.4c-2.6 2.8-2.6 10.4 0 13.2M8 1.4c2.6 2.8 2.6 10.4 0 13.2" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`;

  /** What a new site is called when its name is left empty, and the pictures that new sites take in turn. */
  const SUGGESTED = ["Habit tracker", "Recipe book", "Photo album", "Family blog"];
  const NEW_PICTURES = ["notes", "gallery"];
  const MOST_CARDS = 6;
  /** The words of each level, for the tag on a Wire and for the sentence that says who can do what. */
  const LEVELS = {
    view: { tag: "VIEW", verb: "open" },
    use: { tag: "USE", verb: "use" },
    control: { tag: "CONTROL", verb: "control" },
  };

  // The first Room is the one that the opening drags the new site into. Private is always the last Room.
  const ROOMS = [
    {
      id: "friends",
      name: "Friends",
      color: "var(--pink)",
      wires: [{ who: "Maya, Sam", people: "Maya and Sam", level: "view" }],
    },
    {
      id: "family",
      name: "Family",
      color: "var(--info)",
      wires: [{ who: "Mom, Dad", people: "Mom and Dad", level: "use" }],
    },
    { id: "private", name: "Private", wires: [] },
  ];
  const CARDS = [
    { id: "me", name: "My site", roomId: "private", public: true },
    { id: "trip", name: "Trip planner", roomId: "friends" },
    { id: "habits", name: "Habit tracker", roomId: "private" },
    { id: "server", name: "Home server", roomId: "family", machine: true },
  ];

  // A wide frame and a phone's tall one: [x, y, w, h] of a Room and the [x, y] centre of a card.
  const WIDE = {
    w: 640,
    h: 516,
    friends: [16, 60, 296, 200],
    family: [328, 60, 296, 200],
    private: [16, 292, 608, 208],
    me: [110, 400],
    trip: [100, 172],
    habits: [290, 400],
    server: [476, 172],
  };
  const TALL = {
    w: 420,
    h: 600,
    friends: [12, 56, 192, 228],
    family: [216, 56, 192, 228],
    private: [12, 312, 396, 276],
    me: [110, 440],
    trip: [108, 186],
    habits: [300, 440],
    server: [312, 186],
  };
  // /enterprise/ asks for a company's map with data-map="company": three team Rooms, and their own sites and machine.
  if (root.dataset.map === "company") {
    ROOMS.splice(
      0,
      ROOMS.length,
      {
        id: "sales",
        name: "Sales",
        color: "var(--pink)",
        wires: [{ who: "Sales team", people: "the Sales team", level: "view" }],
      },
      {
        id: "engineering",
        name: "Engineering",
        color: "var(--info)",
        wires: [{ who: "Engineers", people: "the Engineering team", level: "control", passkey: true }],
      },
      {
        id: "contractors",
        name: "Contractors",
        color: "var(--warning)",
        wires: [
          { who: "Contractors", people: "contractors", level: "view", ends: "7d", until: "for 7 more days" },
        ],
      },
      { id: "private", name: "Private", wires: [] },
    );
    CARDS.splice(
      0,
      CARDS.length,
      { id: "me", name: "Status page", roomId: "private", public: true },
      { id: "trip", name: "Internal docs", roomId: "contractors" },
      { id: "habits", name: "Sales report", roomId: "private" },
      { id: "server", name: "build-01", roomId: "engineering", machine: true },
    );
    SUGGESTED.splice(0, SUGGESTED.length, "Sales report", "Billing portal", "Team wiki", "HR handbook");
    Object.assign(WIDE, {
      sales: [16, 60, 180, 200],
      engineering: [208, 60, 200, 200],
      contractors: [420, 60, 204, 200],
      private: [16, 292, 608, 208],
      me: [110, 400],
      habits: [290, 400],
      server: [308, 172],
      trip: [522, 172],
    });
    Object.assign(TALL, {
      h: 660,
      sales: [12, 56, 192, 206],
      engineering: [216, 56, 192, 206],
      contractors: [12, 290, 396, 164],
      private: [12, 482, 396, 166],
      me: [110, 580],
      habits: [300, 580],
      server: [312, 176],
      trip: [110, 387],
    });
  }

  /** A phone's window; a short desktop window keeps the wide map, only smaller. */
  const TALL_BELOW = 620;

  /** The size of a card before it is laid out; draw() reads the real size once it is. */
  const CARD_W = 132;
  const SITE_H = 109;
  const MACHINE_H = 64;
  /** Space inside a Room: above the cards for its title and Wires, and on the other sides. */
  const HEAD = 40;
  const PAD = 10;
  /** How far one press of an arrow key moves a card. */
  const STEP = 24;
  /** How long the bar stays before it leaves by itself. */
  const TOAST_MS = 3600;
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));

  const clamp = (value, low, high) => (low > high ? (low + high) / 2 : Math.min(high, Math.max(low, value)));
  const list = (names) =>
    names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

  const stage = document.createElement("div");
  stage.className = "try-stage";
  const said = document.createElement("p");
  said.className = "try-said";
  said.setAttribute("aria-live", "polite");
  const toast = document.createElement("div");
  toast.className = "try-toast";
  toast.setAttribute("aria-hidden", "true");
  const addButton = document.createElement("button");
  addButton.type = "button";
  addButton.className = "btn primary try-new";
  addButton.textContent = "+ Add site";
  const form = document.createElement("form");
  form.className = "try-form";
  form.hidden = true;
  form.innerHTML = `<label>Site name <input maxlength="24" autocomplete="off" /></label><button type="submit" class="btn primary">Add</button>`;
  const input = form.querySelector("input");
  const formAdd = form.querySelector("button");
  root.append(stage, said, toast, addButton, form);

  let plan = WIDE;
  let scale = 1;
  let touched = false;
  /** The card under the pointer or the opening, so draw() can light the Room it would land in. */
  let held = null;
  let hintRun = 0;
  /** Ends the opening at once, before a press of the visitor counts. */
  let stopHint = () => {};
  let rooms = [];
  let cards = [];

  const roomOf = (card) => rooms.find((room) => room.id === card.roomId) ?? rooms.at(-1);
  const isPrivate = (room) => room.wires.length === 0;

  /** Who can reach a card: the Wires of its Room, and anyone with the address when it is public. */
  function reach(card) {
    const parts = roomOf(card).wires.map(
      (wire) =>
        `${wire.people} can ${LEVELS[wire.level].verb} it${wire.passkey ? " with a passkey" : ""}${wire.until ? ` ${wire.until}` : ""}`,
    );
    if (!card.public) return parts.length > 0 ? list(parts) : "only you can open it";
    return ["anyone with the address can view it", ...(parts.length > 0 ? [`and ${list(parts)}`] : [])].join(
      ", ",
    );
  }
  const sentence = (text) => text.charAt(0).toUpperCase() + text.slice(1);

  const size = (card) => ({
    w: card.el.offsetWidth || CARD_W,
    h: card.el.offsetHeight || (card.machine ? MACHINE_H : SITE_H),
  });
  /** The box that the centre of a card may take inside a Room. */
  function bounds(card, room) {
    const { w, h } = size(card);
    return {
      x0: room.x + PAD + w / 2,
      x1: room.x + room.w - PAD - w / 2,
      y0: room.y + HEAD + h / 2,
      y1: room.y + room.h - PAD - h / 2,
    };
  }
  const fitInto = (card, room) => {
    const box = bounds(card, room);
    card.x = clamp(card.x, box.x0, box.x1);
    card.y = clamp(card.y, box.y0, box.y1);
  };
  /** How far a point is from a Room: 0 inside it. */
  const gap = (point, room) =>
    Math.hypot(
      Math.max(room.x - point.x, 0, point.x - room.x - room.w),
      Math.max(room.y - point.y, 0, point.y - room.y - room.h),
    );
  const nearest = (point, among = rooms) =>
    among.reduce((best, room) => (gap(point, room) < gap(point, best) ? room : best));

  const save = () => cards.map(({ x, y, roomId }) => ({ x, y, roomId }));
  const load = (saved) => cards.forEach((card, i) => Object.assign(card, saved[i]));

  function draw() {
    const target = held ? nearest(held) : null;
    for (const room of rooms) room.el.classList.toggle("over", room === target);
    for (const card of cards) {
      const room = roomOf(card);
      card.el.style.left = `${card.x}px`;
      card.el.style.top = `${card.y}px`;
      // Bloom: a card with no Wire and not public stays grey, as on the real map.
      card.el.classList.toggle("shared", card.public || !isPrivate(room));
      card.el.classList.toggle("public", card.public);
      card.pub.setAttribute("aria-pressed", String(card.public));
      card.el.setAttribute(
        "aria-label",
        `${card.name}, in ${room.name}${card.public ? ", public" : ""}: ${reach(card)}. Arrow keys or Enter move it to another Room.`,
      );
    }
  }

  /** The bar slides in, stays a moment and leaves by itself; a newer change replaces it and starts the time again. */
  let toastTimer = 0;
  function announce(lines) {
    toast.replaceChildren(
      ...lines.map((line) => Object.assign(document.createElement("p"), { textContent: line })),
    );
    said.textContent = lines.join(". ");
    toast.classList.add("on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove("on"), TOAST_MS);
  }

  /** One line for a card that changed Room. The Wire of Everyone on the card moves with it. */
  function moved(card, from) {
    if (card.roomId === from) return;
    const room = roomOf(card);
    if (!isPrivate(room)) return announce([`${card.name} moved to ${room.name}. ${sentence(reach(card))}`]);
    announce([
      card.public
        ? `${card.name} moved to ${room.name} and is still public. Anyone with the address can view it`
        : `${card.name} is private again`,
    ]);
  }

  /** Moves cards with a short spring when motion is on. */
  function glide() {
    stage.classList.add("glide");
    draw();
    setTimeout(() => stage.classList.remove("glide"), 320);
  }

  /** The dialog of a card that would become public. It answers true or false; Escape is Cancel. */
  function ask(card) {
    const box = document.createElement("div");
    box.className = "try-ask";
    box.innerHTML = `<div class="try-ask-box" role="alertdialog" aria-modal="true"><p></p><div><button type="button" class="btn">Cancel</button><button type="button" class="btn primary">Make it public</button></div></div>`;
    const text = box.querySelector("p");
    text.id = `try-ask-${card.id}`;
    text.textContent = `Make ${card.name} public? Everyone gets a view Wire: anyone with the address can view it. It stays in ${roomOf(card).name}, and its other Wires stay as they are.`;
    box.firstElementChild.setAttribute("aria-labelledby", text.id);
    const [no, yes] = box.querySelectorAll("button");
    root.append(box);
    yes.focus({ preventScroll: true });
    return new Promise((done) => {
      const close = (answer) => {
        box.remove();
        done(answer);
      };
      no.addEventListener("click", () => close(false));
      yes.addEventListener("click", () => close(true));
      box.addEventListener("keydown", (event) => {
        if (event.key === "Escape") close(false);
        // Focus stays on the two buttons while the dialog is open.
        if (event.key === "Tab") {
          event.preventDefault();
          (document.activeElement === yes ? no : yes).focus({ preventScroll: true });
        }
      });
    });
  }

  async function togglePublic(card) {
    touched = true;
    stopHint();
    if (!card.public && !(await ask(card))) {
      card.pub.focus({ preventScroll: true });
      return;
    }
    card.public = !card.public;
    draw();
    card.pub.focus({ preventScroll: true });
    const room = roomOf(card).name;
    announce([
      card.public
        ? `${card.name} is public and stays in ${room}. Everyone can view it: anyone with the address`
        : `${card.name} is not public any more: its Wire for Everyone is gone. ${sentence(reach(card))}`,
    ]);
  }

  const point = (event) => {
    const box = stage.getBoundingClientRect();
    return { x: (event.clientX - box.left) / scale, y: (event.clientY - box.top) / scale };
  };

  /** The centre of a card while it is carried: anywhere on the map, so it can cross the gap between Rooms. */
  const carry = (card, x, y) => {
    const { w, h } = size(card);
    card.x = clamp(x, w / 2 + 4, plan.w - w / 2 - 4);
    card.y = clamp(y, h / 2 + 4, plan.h - h / 2 - 4);
  };

  /** A drag: the card follows the pointer, and lands in the Room nearest to its centre. */
  function draggable(card) {
    const el = card.el;
    el.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || event.target.closest(".try-pub")) return;
      event.preventDefault();
      touched = true;
      stopHint();
      el.focus({ preventScroll: true });
      el.setPointerCapture(event.pointerId);
      const before = save();
      const from = card.roomId;
      const start = point(event);
      const [dx, dy] = [start.x - card.x, start.y - card.y];
      held = card;
      el.classList.add("held");
      const move = (each) => {
        const at = point(each);
        carry(card, at.x - dx, at.y - dy);
        draw();
      };
      const finish = (each) => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", finish);
        el.removeEventListener("pointercancel", finish);
        el.classList.remove("held");
        held = null;
        if (each.type === "pointercancel") {
          load(before);
          return draw();
        }
        const room = nearest(card);
        card.roomId = room.id;
        fitInto(card, room);
        glide();
        moved(card, from);
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", finish);
      el.addEventListener("pointercancel", finish);
    });
  }

  /** The Rooms past the edge of a Room in the direction of an arrow key. */
  const beyond = (room, dx, dy) =>
    rooms.filter(
      (other) =>
        other !== room &&
        (dx > 0
          ? other.x >= room.x + room.w
          : dx < 0
            ? other.x + other.w <= room.x
            : dy > 0
              ? other.y >= room.y + room.h
              : other.y + other.h <= room.y),
    );

  /** An arrow key moves the card inside its Room; at the edge of the Room it moves the card into the next Room. */
  function nudge(card, dx, dy) {
    const room = roomOf(card);
    const box = bounds(card, room);
    const to = { x: card.x + dx * STEP, y: card.y + dy * STEP };
    const atEdge =
      (dx > 0 && card.x >= box.x1 - 0.5) ||
      (dx < 0 && card.x <= box.x0 + 0.5) ||
      (dy > 0 && card.y >= box.y1 - 0.5) ||
      (dy < 0 && card.y <= box.y0 + 0.5);
    const next = atEdge ? beyond(room, dx, dy) : [];
    if (next.length === 0) {
      Object.assign(card, to);
      fitInto(card, room);
      return draw();
    }
    const target = nearest(to, next);
    Object.assign(card, to, { roomId: target.id });
    fitInto(card, target);
    glide();
  }

  /** The spot in a Room that is furthest from the other cards in it. */
  function freeSpot(room, card) {
    const box = bounds(card, room);
    const others = cards.filter((other) => other !== card && other.roomId === room.id);
    let best = { x: clamp(box.x0, box.x0, box.x1), y: clamp(box.y0, box.y0, box.y1) };
    let space = -1;
    for (let y = box.y0; y <= box.y1; y += 12) {
      for (let x = box.x0; x <= box.x1; x += 12) {
        const closest = Math.min(
          Infinity,
          ...others.map((other) => Math.hypot((x - other.x) / CARD_W, (y - other.y) / SITE_H)),
        );
        if (closest > space) {
          space = closest;
          best = { x, y };
        }
      }
    }
    return best;
  }

  function keys(card) {
    card.el.addEventListener("keydown", (event) => {
      // Keys on the Everyone switch inside the card belong to the switch.
      if (event.target !== card.el) return;
      const delta = {
        ArrowLeft: [-1, 0],
        ArrowRight: [1, 0],
        ArrowUp: [0, -1],
        ArrowDown: [0, 1],
      }[event.key];
      const next = event.key === "Enter" || event.key === " ";
      if (!delta && !next) return;
      event.preventDefault();
      touched = true;
      stopHint();
      const from = card.roomId;
      if (delta) nudge(card, ...delta);
      else {
        const room = rooms[(rooms.indexOf(roomOf(card)) + 1) % rooms.length];
        Object.assign(card, freeSpot(room, card), { roomId: room.id });
        glide();
      }
      moved(card, from);
    });
  }

  function addCard(each, x, y) {
    const el = document.createElement("div");
    el.className = "try-card";
    el.tabIndex = 0;
    el.setAttribute("role", "group");
    el.setAttribute("aria-roledescription", each.machine ? "machine card" : "site card");
    el.dataset.card = each.id;
    el.classList.toggle("machine", Boolean(each.machine));
    const picture = PICTURES[each.picture ?? each.id];
    // A site is a browser window; a server is a rack, so the two read apart at a glance.
    el.innerHTML = each.machine
      ? `<svg class="try-pic" viewBox="0 0 132 38" aria-hidden="true">${picture}</svg><span class="try-title"></span>`
      : `<span class="try-bar"><i></i><i></i><i></i></span><svg class="try-pic" viewBox="0 0 132 64" aria-hidden="true">${picture}</svg><span class="try-title"></span>`;
    el.querySelector(".try-title").textContent = each.name;
    const pub = document.createElement("button");
    pub.type = "button";
    pub.className = "try-pub";
    pub.innerHTML = `${GLOBE}<span>Everyone</span>`;
    pub.setAttribute("aria-label", `View Wire for Everyone: ${each.name}`);
    el.append(pub);
    stage.append(el);
    const card = { roomId: "private", public: false, ...each, x, y, el, pub };
    cards.push(card);
    pub.addEventListener("click", () => void togglePublic(card));
    draggable(card);
    keys(card);
    return card;
  }

  /** A new site: it is online at once, and private until it is dragged into a Room or gets a Wire for Everyone. */
  function createSite(name) {
    const used = cards.filter((card) => !CARDS.some((each) => each.id === card.id));
    const first = !cards.some((card) => card.id === "habits");
    const each = first
      ? { id: "habits", name, roomId: "private" }
      : {
          id: `site-${cards.length}`,
          name,
          roomId: "private",
          picture: NEW_PICTURES[used.length % NEW_PICTURES.length],
        };
    const card = addCard(each, ...plan.habits);
    if (first) fitInto(card, roomOf(card));
    else Object.assign(card, freeSpot(roomOf(card), card));
    card.el.classList.add("born");
    draw();
    announce([`${name} is online and private`]);
    addButton.hidden = cards.length >= MOST_CARDS;
    return card;
  }

  const closeForm = () => {
    form.hidden = true;
    input.value = "";
  };

  addButton.addEventListener("click", () => {
    touched = true;
    stopHint();
    form.hidden = !form.hidden;
    if (form.hidden) return closeForm();
    input.placeholder = SUGGESTED.find((name) => !cards.some((card) => card.name === name)) ?? "My site";
    input.focus({ preventScroll: true });
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const name = input.value.trim() || input.placeholder;
    closeForm();
    createSite(name).el.focus({ preventScroll: true });
  });
  form.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    closeForm();
    addButton.focus({ preventScroll: true });
  });

  /** A tag on a Room's title line. */
  const tag = (className, text, label) => {
    const el = document.createElement("span");
    el.className = className;
    el.textContent = text;
    if (label) el.setAttribute("aria-label", label);
    return el;
  };

  function build() {
    stopHint();
    hintRun += 1;
    plan = innerWidth < TALL_BELOW ? TALL : WIDE;
    stage.replaceChildren();
    stage.style.width = `${plan.w}px`;
    stage.style.height = `${plan.h}px`;
    root.style.aspectRatio = `${plan.w} / ${plan.h}`;

    rooms = ROOMS.map((each) => {
      const [x, y, w, h] = plan[each.id];
      const el = document.createElement("div");
      el.className = "try-room";
      el.classList.toggle("private", isPrivate(each));
      if (each.color) el.style.setProperty("--c", each.color);
      Object.assign(el.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
      const head = document.createElement("div");
      head.className = "try-room-head";
      head.append(tag("try-room-tab", each.name));
      if (isPrivate(each)) head.append(tag("try-tag", "0 Wires"));
      for (const wire of each.wires) {
        const { tag: level } = LEVELS[wire.level];
        const tier = tag(`try-tag ${wire.level}`, wire.passkey ? `${level} 🔑` : level);
        if (wire.passkey) tier.title = "Needs a passkey";
        head.append(tag("try-who", wire.who), tier);
        if (wire.ends) head.append(tag("try-tag", `⏱ ${wire.ends}`, wire.until));
      }
      el.append(head);
      stage.append(el);
      return { ...each, x, y, w, h, el };
    });

    // The opening adds the first new site. Without motion there is no opening, so it is there from the start.
    cards = [];
    for (const each of CARDS) {
      if (each.id !== "habits" || still) addCard(each, ...plan[each.id]);
    }
    for (const card of cards) fitInto(card, roomOf(card));
    addButton.hidden = cards.length >= MOST_CARDS;
    draw();
  }

  /** Add site sits on the title line of Private, where new sites start, at the size of the page and not of the map. */
  function placeTools() {
    const room = rooms.at(-1);
    const right = `${root.clientWidth - (room.x + room.w - 12) * scale}px`;
    const top = room.y * scale - addButton.offsetHeight / 2;
    Object.assign(addButton.style, { right, top: `${top}px` });
    Object.assign(form.style, { right, top: `${top + addButton.offsetHeight + 8}px` });
  }

  /**
   * The opening, once the map is in view: a pointer clicks Add site, types a name, adds the site in Private, and drags
   * it into the first Room. A press or a key of the visitor stops it, and what it was carrying goes back.
   */
  async function hint() {
    const run = ++hintRun;
    const room = rooms[0];
    const name = SUGGESTED[0];
    const cursor = document.createElement("div");
    cursor.className = "try-cursor";
    cursor.innerHTML = `<svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true"><path d="M4 2l15 9.5-6.6 1.3 3.9 7.3-2.9 1.5-3.9-7.3L4 19z" fill="#19191b" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
    root.append(cursor);
    let card = null;
    let home = null;
    stopHint = () => {
      stopHint = () => {};
      hintRun += 1;
      cursor.remove();
      closeForm();
      addButton.classList.remove("down");
      formAdd.classList.remove("down");
      if (card && home) {
        Object.assign(card, home);
        card.el.classList.remove("held");
        held = null;
        draw();
      }
    };
    const live = () => run === hintRun;
    const pause = async (ms) => {
      await wait(ms);
      return live();
    };
    const centre = (el) => {
      const [box, frame] = [el.getBoundingClientRect(), root.getBoundingClientRect()];
      return { x: box.left - frame.left + box.width / 2, y: box.top - frame.top + box.height / 2 };
    };
    let at = { x: root.clientWidth - 20, y: root.clientHeight - 20 };
    /** Moves the pointer, in pixels of the frame, and answers false once the visitor took over. */
    const move = (to, ms, step) =>
      new Promise((done) => {
        const from = at;
        const began = performance.now();
        const frame = (now) => {
          if (!live()) return done(false);
          const t = Math.min(1, (now - began) / ms);
          const eased = t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
          at = { x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased };
          cursor.style.transform = `translate(${at.x}px, ${at.y}px)`;
          step?.();
          if (t < 1) requestAnimationFrame(frame);
          else done(true);
        };
        requestAnimationFrame(frame);
      });
    const click = async (el) => {
      el.classList.add("down");
      if (!(await pause(160))) return false;
      el.classList.remove("down");
      return true;
    };

    cursor.classList.add("on");
    if (!(await move(centre(addButton), 800))) return;
    if (!(await click(addButton))) return;
    form.hidden = false;
    if (!(await pause(260))) return;
    for (let typed = 1; typed <= name.length; typed += 1) {
      input.value = name.slice(0, typed);
      if (!(await pause(60))) return;
    }
    if (!(await move(centre(formAdd), 420))) return;
    if (!(await click(formAdd))) return;
    closeForm();
    card = createSite(name);
    if (!(await pause(1300))) return;

    home = { x: card.x, y: card.y, roomId: card.roomId };
    if (!(await move({ x: card.x * scale, y: card.y * scale }, 600))) return;
    held = card;
    card.el.classList.add("held");
    const spot = freeSpot(room, card);
    const carried = await move({ x: spot.x * scale, y: spot.y * scale }, 1300, () => {
      card.x = at.x / scale;
      card.y = at.y / scale;
      draw();
    });
    if (!carried) return;
    home = null;
    stopHint();
    held = null;
    card.el.classList.remove("held");
    card.roomId = room.id;
    Object.assign(card, spot);
    draw();
    moved(card, "private");
  }

  const fit = () => {
    if (!touched && innerWidth < TALL_BELOW !== (plan === TALL)) build();
    scale = root.clientWidth / plan.w;
    stage.style.transform = `scale(${scale})`;
    placeTools();
  };

  build();
  fit();
  new ResizeObserver(fit).observe(root);

  if (!still) {
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        seen.disconnect();
        setTimeout(() => {
          if (!touched) void hint();
        }, 900);
      },
      { threshold: 0.6 },
    );
    seen.observe(root);
  }
})();
