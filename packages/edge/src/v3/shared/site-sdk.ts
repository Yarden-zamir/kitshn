// The zero-build client of an Active Site, served at `/_kitshn/sdk.js` as one ES module with no dependencies:
// `import kitshn from "/_kitshn/sdk.js"`. It is plain JavaScript in a string, so the Worker serves it as written; it
// omits full-line comments from the served text to keep the download small. `sdk.test.ts` imports it and checks its
// gzipped size.
export const SDK_SOURCE = String.raw`// kitshn Active Site client. Docs: /_kitshn/ routes of this site.
const BASE = "/_kitshn/";
const enc = encodeURIComponent;

export class KitshnError extends Error {
  constructor(status, body) {
    const error = body && typeof body === "object" ? body.error : null;
    super((error && error.message) || "HTTP " + status);
    this.status = status;
    this.code = (error && error.code) || "http";
    // A 401 (code sign-in or passkey) names where to sign in: /_kitshn/login or /_kitshn/login/passkey.
    this.login = body && typeof body === "object" && typeof body.login === "string" ? body.login : null;
    this.body = body;
  }
}

function condition(o) {
  if (Object.hasOwn(o, "ifRevision")) {
    if (o.ifVersion !== undefined || typeof o.ifRevision !== "string" || !/^r[0-9a-f]{32}$/.test(o.ifRevision)) throw new Error("Use one valid revision.");
    return '"' + o.ifRevision + '"';
  }
  if (o.ifVersion !== undefined) return '"v' + o.ifVersion + '"';
}

// One call. Every write sends X-Kitshn-Requested, the CSRF header of kitshn. ifVersion sends If-Match.
async function call(method, path, body, opts) {
  const o = opts || {};
  const headers = Object.assign({}, o.headers);
  if (method !== "GET") headers["x-kitshn-requested"] = "1";
  const match = condition(o);
  if (match) headers["if-match"] = match;
  const init = { method, headers, credentials: "same-origin" };
  if (body !== undefined) {
    if (!o.raw) headers["content-type"] = "application/json";
    init.body = o.raw ? body : JSON.stringify(body);
  }
  const res = await fetch(BASE + path, init);
  if (res.status === 204) return null;
  const json = (res.headers.get("content-type") || "").includes("json");
  const data = json ? await res.json() : await res.text();
  if (!res.ok) throw new KitshnError(res.status, data);
  return data;
}

// The one live socket of the page, opened on the first listener and closed after the last one. It reconnects with
// exponential backoff and tells listeners {type: "connected"} on each open, so they read fresh values.
const listeners = new Set();
let socket = null;
let open = false;
let retry = 0;
let timer = null;

function connect() {
  if (socket || listeners.size === 0) return;
  const ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + BASE + "live");
  socket = ws;
  let ping = null;
  ws.onopen = () => {
    if (socket !== ws) return;
    open = true;
    retry = 0;
    ping = setInterval(() => ws.send("ping"), 30000);
    emit({ type: "connected" });
  };
  ws.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    emit(message);
  };
  ws.onclose = () => {
    clearInterval(ping);
    if (socket !== ws) return;
    open = false;
    socket = null;
    if (listeners.size > 0) timer = setTimeout(connect, Math.min(30000, 500 * 2 ** retry++));
  };
}

function emit(message) {
  for (const listener of [...listeners]) {
    try {
      listener(message);
    } catch (error) {
      console.error(error);
    }
  }
}

function listen(fn) {
  listeners.add(fn);
  if (open)
    queueMicrotask(() => {
      if (!listeners.has(fn)) return;
      try {
        fn({ type: "connected" });
      } catch (error) {
        console.error(error);
      }
    });
  else connect();
  return () => {
    listeners.delete(fn);
    if (listeners.size > 0) return;
    // A reconnect that waits ends too, so a page with no listener opens no socket later.
    clearTimeout(timer);
    timer = null;
    if (!socket) return;
    const ws = socket;
    open = false;
    socket = null;
    ws.close();
  };
}

export const onEvent = (cb) => listen(cb);
export const onPresence = (cb) => listen((m) => m.type === "presence" && cb(m));

export const me = () => call("GET", "me");

export function login(returnTo) {
  discard();
  location.href = BASE + "login?next=" + enc(returnTo || location.pathname + location.search + location.hash);
}

export function logout() {
  discard();
  location.href = BASE + "logout";
}

// A key: the state document, a shared key or a key of the signed-in person. subscribe gets the entry now and after
// each change; a key that does not exist reads as value null, version 0.
function entry(path, key, mine, debounceMs) {
  const empty = { value: null, version: 0, updatedAt: null, updatedBy: null };
  const saves = debounceMs ? autosave(path, debounceMs, empty) : null;
  const get = () =>
    saves ? saves.get() : call("GET", path).catch((error) => {
      if (error.status === 404) return empty;
      throw error;
    });

  return {
    ...(saves || {
      set: (value, opts) => call("PUT", path, value, opts),
      patch: (value, opts) => call("PATCH", path, value, opts),
      delete: (opts) => call("DELETE", path, undefined, opts),
    }),
    get,
    subscribe(cb) {
      let turn = 0, last = 0;
      // Each value has the turn in which its read or its event came. A read that answers late never replaces a newer one.
      const show = (at) => (value) => at < last || (last = at, cb(value));
      const stop = listen((m) => {
        if (m.type === "connected") get().then(show(++turn), console.error);
        else if (m.type === "kv" && m.key === key && (mine ? m.scope !== "shared" : m.scope === "shared")) show(++turn)(m);
      });
      return () => {
        last = Infinity;
        stop();
      };
    },
  };
}

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
// Recursive RFC 7396 merge patch onto a full waiting value (null removes nested keys).
function patched(value, patch) {
  if (!isObject(patch)) return patch;
  const out = Object.assign(Object.create(null), isObject(value) ? value : {});
  for (const k of Object.keys(patch)) {
    if (patch[k] === null) delete out[k];
    else out[k] = isObject(patch[k]) ? patched(out[k], patch[k]) : patch[k];
  }
  return out;
}
const drafts = new Map();
let edits = 0, failedSave = false;
const discard = () => drafts.forEach((_,cancel) => cancel());
globalThis.addEventListener?.("pagehide", discard);

function autosave(path, delay, empty) {
  const identity = me().then(m => m?.saveScope, () => null);
  const queue = [];
  let timer, running, inFlight, failure, closed, last, epoch = 0;
  const cancel = () => {
    clearTimeout(timer);
    epoch++;
    if (!running) drafts.delete(cancel);
    const work = queue.splice(0);
    for (const job of work) job.reject(failure || new DOMException("Save canceled", "AbortError"));
    return work.length;
  };
  const get = async () => {
    const scope = await identity;
    if (!scope) throw new Error("Reopen this editor to confirm the account.");
    const before = last;
    const value = await call("GET", "autosave/" + path, undefined, {headers: {"x-kitshn-scope":scope}}).catch(e => {
      if (e.status === 404 && e.code === "missing-key") return empty;
      throw e;
    });
    if (last === before) last = value;
    return value;
  };
  async function drain() {
    const scope = await identity;
    let previous;
    while (queue[0]?.ready) {
      const job = queue.shift();
      const start = epoch;
      try {
        if (!scope) throw new Error("Reopen this editor to confirm the account.");
        if (failure) throw failure;
        const opts = job.opts;
        opts.headers = { ...opts.headers, "x-kitshn-scope": scope };
        // Advance only within the original window. A concurrent change must still conflict.
        if (job.chain) {
          delete opts.ifVersion;
          opts.ifRevision = previous.revision;
        }
        if (job.method === "DELETE" && !condition(opts)) {
          const current = last || await get();
          if (start !== epoch) {
            job.reject(new DOMException("Save canceled", "AbortError"));
            continue;
          }
          if (current.version === 0) opts.ifVersion = 0;
          else opts.ifRevision = current.revision;
        }
        inFlight = true;
        last = previous = await call(job.method, "autosave/" + path, job.value, opts);
        job.resolve(last);
      } catch (e) {
        failedSave = true;
        failure = e || new Error("Save outcome unknown.");
        job.reject(e);
        cancel();
      } finally {
        inFlight = false;
      }
    }
    if (!queue.length) drafts.delete(cancel);
    running = null;
  }
  const flush = async () => {
    clearTimeout(timer);
    const target = queue.at(-1);
    for (const job of queue) job.ready = true;
    if (queue.length && !running) running = drain();
    if (target) return target.promise;
    await running;
    if (failure) throw failure;
    return last;
  };
  const write = async (method, value, opts) => {
    if (closed || failure) throw failure || new Error("Editor closed.");
    const options = { ...opts };
    const match = condition(options);
    if (method === "DELETE") {
      const pending = queue.find(job => job.match);
      if (!match && !inFlight && pending) {
        if (pending.opts.ifRevision) options.ifRevision = pending.opts.ifRevision;
        else options.ifVersion = pending.opts.ifVersion;
      }
      closed = true;
      cancel();
    } else value = JSON.parse(JSON.stringify(value));
    const prior = queue.at(-1)?.ready ? null : queue.at(-1);
    if (prior && match !== prior.match) throw new Error("A different conditional save is pending.");
    let job = prior;
    // A patch after removal can require two operations. Only fold onto a known full value.
    if (prior && !options.headers && !prior.opts.headers && (method === "PUT" || prior.method === "PUT")) {
      prior.value = method === "PUT" ? value : patched(prior.value, value);
      prior.method = "PUT";
      // A replacement supersedes every unsent patch back to the last flush or custom headers.
      while (method === "PUT" && queue.length > 1) {
        const earlier = queue.at(-2);
        if (earlier.ready || earlier.opts.headers) break;
        queue.pop().resolve(earlier.promise);
        earlier.method = "PUT";
        earlier.value = value;
        job = earlier;
      }
    } else {
      job = { method, value, opts: options, match, chain: prior && !!match };
      job.promise = new Promise((resolve, reject) => Object.assign(job, {resolve, reject}));
      queue.push(job);
    }
    edits++;
    drafts.set(cancel,flush);
    clearTimeout(timer);
    if (method === "DELETE") flush().catch(() => {});
    else timer = setTimeout(() => flush().catch(() => {}), delay);
    return job.promise;
  };
  return { get, flush, cancel, set: (v,o) => write("PUT",v,o), patch: (v,o) => write("PATCH",v,o), delete: o => write("DELETE",undefined,o) };
}

// The app owns the update prompt and must confirm that any work outside autosave is safe.
export function watchRelease(offer, preserve) {
  let from = performance.getEntriesByType("navigation")[0]?.serverTiming?.find(t=>t.name==="kitshn")?.description;
  let offered, stopped, pending;
  const update = async () => {
    const before = edits;
    await Promise.all([...drafts.values()].map(flush=>flush()));
    if (failedSave || stopped || await preserve?.() !== true || failedSave || stopped || before !== edits || drafts.size)
      throw new Error("Keep this tab open until your work is saved.");
    location.reload();
  };
  async function probe() {
    let res;
    // It asks for the page itself, so a page of an app without a file of its own answers 200 and leaves no error.
    try { res = await fetch(location.href,{method:"HEAD",mode:"same-origin",headers:{accept:"text/html"},cache:"no-store",redirect:"error"}); }
    catch { return; }
    const to = res.headers.get("x-kitshn-release");
    if (stopped || !to || (!res.ok && res.status !== 404)) return;
    from ||= to;
    if (to !== from && to !== offered) {
      offered = to;
      offer({from,to,update});
    }
  }
  // Element focus and failed images never prompt a probe. Failed chunks and a restored page always do.
  let last = 0;
  const seen = e => {
    const own = e?.target === e?.currentTarget, chunk = /^(SCRIPT|LINK)$/.test(e?.target?.tagName);
    if (e && (e.type == "focus" && !own || e.type == "error" && !chunk ||
      !chunk && !e.persisted && e.type != "vite:preloadError" && Date.now() - last < 3e4)) return pending;
    last = Date.now();
    return pending ||= probe().finally(()=>{ pending = null; });
  };
  const events = ["pageshow","focus","error","unhandledrejection","vite:preloadError"];
  // The public check ignores its argument, so it always probes even as an event handler.
  const check = () => seen();
  events.forEach(name=>addEventListener(name,seen,true));
  check();
  return {check,stop(){stopped=true; events.forEach(name=>removeEventListener(name,seen,true));}};
}

export const state = (opts) => entry("state", "state", false, opts && opts.debounceMs);

export function kv(key, opts) {
  const mine = !!opts && opts.scope === "me";
  return entry((mine ? "kv/me/" : "kv/") + enc(key), key, mine, opts && opts.debounceMs);
}

export const prepare = (action, name = "") => call("POST","recovery/prepare",{action,name});
export const status = handle => call("POST","recovery/check",handle);
function proof(handle, action, name, opts) {
  if (!handle?.id || handle.action !== action || handle.name !== name) throw new Error("Prepare this action first.");
  return {...opts,headers:{...opts?.headers,"x-kitshn-request-id":handle.id}};
}

export function collection(name) {
  const path = "data/" + enc(name);
  const row = (id) => path + "/" + enc(id);
  return {
    list(opts) {
      const o = opts || {};
      const q = new URLSearchParams();
      if (o.where) q.set("where", JSON.stringify(o.where));
      for (const k of ["sort", "dir", "limit", "cursor", "includeTotal"]) if (o[k] != null) q.set(k, String(o[k]));
      const text = String(q);
      return call("GET", path + (text ? "?" + text : ""));
    },
    get: (id) => call("GET", row(id)),
    async prepareAdd() {
      const action = await call("POST", "recovery/init", {collection:name});
      if (!action || typeof action.id !== "string") throw new Error("This Site cannot recover a submission.");
      return action;
    },
    addStatus: (id) => call("POST", "recovery/status", {collection:name,id}),
    submit(data, action, opts) {
      if (!action || typeof action.id !== "string") throw new Error("Prepare this submission first.");
      return call("POST","recovery/create/"+enc(name)+(opts?.id ? "?id="+enc(opts.id) : ""),data,{...opts,headers:{...opts?.headers,"x-kitshn-request-id":action.id}});
    },
    submitPatch: (id, patch, handle, opts) => call("PATCH","recovery/edit/"+enc(name)+"/"+enc(id),patch,proof(handle,"patch",name,opts)),
    submitDelete: (id, handle, opts) => call("DELETE","recovery/edit/"+enc(name)+"/"+enc(id),undefined,proof(handle,"delete",name,opts)),
    add: (data, opts) => call("POST", path + (opts && opts.id ? "?id=" + enc(opts.id) : ""), data, opts),
    patch: (id, patch, opts) => call("PATCH", row(id), patch, opts),
    delete: (id, opts) => call("DELETE", row(id), undefined, opts),
    // Row events of this collection, and {type: "connected"} after each (re)connect, when a list should be read again.
    subscribe: (cb) => listen((m) => (m.type === "row" && m.collection === name) || m.type === "connected" ? cb(m) : 0),
  };
}

export const query = (name, params) => call("POST", "query/" + enc(name), { params: params || {} });

export const cleanupUpload = id => call("DELETE","recovery/cleanup/"+enc(id));
export const submitUpload = (file, handle, opts) => sendFile("recovery/upload",file,proof(handle,"upload","",opts));
export const upload = (file, opts) => sendFile("uploads",file,opts);
function sendFile(path,file, opts) {
  const name = (opts && opts.filename) || file.name || "file";
  return call("POST", path, file, {
    raw: true,
    headers: { ...opts?.headers, "content-type": file.type || "application/octet-stream", "x-kitshn-filename": enc(name) },
  });
}

export const deleteUpload = (id) => call("DELETE", "uploads/" + enc(id));

// A queue hook answers {deliveryId, status}; onStatus follows that call live.
export const deliveryStatus = id => call("GET","delivery/"+enc(id));
export const submitHook = (name,payload,handle,opts) => sendHook("recovery/hook/",name,payload,proof(handle,"hook",name,opts));
export const hook = (name,payload,opts) => sendHook("hook/",name,payload,opts);
async function sendHook(path,name, payload, opts) {
  const result = await call("POST", path + enc(name), payload === undefined ? {} : payload, opts);
  if (result && result.deliveryId)
    result.onStatus = (cb) => listen((m) => m.type === "hook" && m.delivery.id === result.deliveryId && cb(m.delivery));
  return result;
}

export const submitOp = (name,input,handle) => call("POST","recovery/op/"+enc(name),input || {},proof(handle,"op",name));
export const askStatus = (askId) => call("GET", "ask/" + enc(askId));

// An op that needs an approval answers {status: "ask", askId, url}; wait() resolves with the final state of the Ask.
// After "approved", call the same op with the same input again: it runs once.
export async function op(name, input) {
  const result = await call("POST", "op/" + enc(name), input || {});
  if (result && result.status === "ask")
    result.wait = async (everyMs) => {
      for (;;) {
        const { status } = await askStatus(result.askId);
        if (status !== "pending") return status;
        await new Promise((resolve) => setTimeout(resolve, everyMs || 3000));
      }
    };
  return result;
}

export const notify = (message) => call("POST", "notify", message);

const kitshn = {
  watchRelease, submitOp, submitHook, deliveryStatus, submitUpload, cleanupUpload, prepare, status, me, login, logout, state, kv, collection, query, upload, deleteUpload, hook, op, askStatus, notify, onEvent, onPresence,
  KitshnError,
};
export default kitshn;
`.replace(/^ *\/\/.*\n/gm, "");
