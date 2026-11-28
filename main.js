// EdgeEver Graph View plugin: notes as nodes, note links (and optionally tags) as edges.
// Single-file ESM bundle with no dependencies. The default export is the plugin;
// the named exports are pure helpers kept separate for tests.

const PANEL_ID = "graph-view";
const MEMO_LINK_PREFIX = "#memo=";
const PAGE_SIZE = 200;
const RELOAD_DELAY_MS = 800;

// Layout tuning (world units). Settled spacing is roughly LINK_DISTANCE between linked notes.
const CHARGE = 120;
const LINK_DISTANCE = 50;
const LINK_STRENGTH = 0.3;
const GRAVITY = 0.04;
const MIN_ZOOM = 0.02;
const WARMUP_BUDGET_MS = 200;

// Mirrors packages/shared/src/note-links.ts in EdgeEver.
export const parseMemoLinkHref = (href) => {
  if (typeof href !== "string" || !href) return null;
  const hash = href.includes("#") ? href.slice(href.lastIndexOf("#")) : href;
  if (!hash.startsWith(MEMO_LINK_PREFIX)) return null;
  const encoded = hash.slice(MEMO_LINK_PREFIX.length);
  if (!encoded) return null;
  try {
    const memoId = decodeURIComponent(encoded);
    return /^[0-9a-f]{32}$/i.test(memoId) ? `memo_${memoId}` : memoId;
  } catch {
    return null;
  }
};

const MARKDOWN_MEMO_LINK = /#memo=([^\s)"'\]>\\]+)/g;
// Links quoted inside code are text, not links.
const stripCode = (markdown) => markdown.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");

export const collectLinkIds = (note) => {
  const ids = new Set();
  const add = (href) => {
    const id = parseMemoLinkHref(href);
    if (id) ids.add(id);
  };
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    add(node.attrs?.href);
    if (Array.isArray(node.marks)) for (const mark of node.marks) add(mark?.attrs?.href);
    if (Array.isArray(node.content)) for (const child of node.content) visit(child);
  };
  visit(note.contentJson);
  for (const match of stripCode(String(note.contentMarkdown ?? "")).matchAll(MARKDOWN_MEMO_LINK)) {
    add(MEMO_LINK_PREFIX + match[1]);
  }
  ids.delete(note.id);
  return [...ids];
};

const noteLabel = (note) => {
  const title = (note.title ?? "").trim();
  if (title) return title;
  const excerpt = (note.excerpt ?? "").trim();
  return excerpt ? excerpt.slice(0, 40) : "Untitled";
};

export const buildGraph = (notes, { includeTags = false } = {}) => {
  const nodes = [];
  const byId = new Map();
  for (const note of notes) {
    if (byId.has(note.id)) continue;
    const node = { id: note.id, kind: "note", label: noteLabel(note), degree: 0 };
    nodes.push(node);
    byId.set(note.id, node);
  }
  const links = [];
  const seen = new Set();
  const addLink = (a, b) => {
    if (a === b) return;
    const key = a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ source: a, target: b });
    byId.get(a).degree += 1;
    byId.get(b).degree += 1;
  };
  for (const note of notes) {
    for (const target of collectLinkIds(note)) if (byId.has(target)) addLink(note.id, target);
  }
  if (includeTags) {
    for (const note of notes) {
      for (const rawTag of note.tags ?? []) {
        const tag = String(rawTag ?? "").trim();
        if (!tag) continue;
        const id = `tag:${tag}`;
        if (!byId.has(id)) {
          const node = { id, kind: "tag", label: `#${tag}`, degree: 0 };
          nodes.push(node);
          byId.set(id, node);
        }
        addLink(note.id, id);
      }
    }
  }
  return { nodes, links };
};

// isStale lets a superseded or closed load stop between pages.
export const loadAllNotes = async (notesApi, onProgress, isStale = () => false) => {
  const all = [];
  const seen = new Set();
  let offset = 0;
  for (;;) {
    if (isStale()) return null;
    const page = await notesApi.queryContent({ sort: "updated-desc", limit: PAGE_SIZE, offset });
    // Offsets can shift while notes change during paging; keep one copy per id.
    for (const note of page.notes) if (!seen.has(note.id)) { seen.add(note.id); all.push(note); }
    onProgress?.(all.length, page.totalCount);
    if (page.nextOffset == null || page.notes.length === 0 || page.nextOffset <= offset) break;
    offset = page.nextOffset;
  }
  return all;
};

// Small force layout: pairwise repulsion, link springs, weak gravity to the origin.
export const createSimulation = (graph, previous = new Map()) => {
  const nodes = graph.nodes.map((node, index) => {
    const old = previous.get(node.id);
    const angle = index * 2.399963;
    const radius = 30 * Math.sqrt(index + 1);
    return {
      ...node,
      x: Number.isFinite(old?.x) ? old.x : Math.cos(angle) * radius,
      y: Number.isFinite(old?.y) ? old.y : Math.sin(angle) * radius,
      vx: 0,
      vy: 0,
      fixed: false,
    };
  });
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const links = graph.links.map((link) => ({ source: byId.get(link.source), target: byId.get(link.target) }));
  let alpha = previous.size ? 0.3 : 1;

  const tick = () => {
    if (alpha < 0.004) return false;
    const n = nodes.length;
    for (let i = 0; i < n; i += 1) {
      const a = nodes[i];
      for (let j = i + 1; j < n; j += 1) {
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        if (dx === 0 && dy === 0) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; }
        const d2 = Math.max(dx * dx + dy * dy, 36);
        const force = (CHARGE * alpha) / d2;
        a.vx -= dx * force; a.vy -= dy * force;
        b.vx += dx * force; b.vy += dy * force;
      }
    }
    for (const { source, target } of links) {
      const dx = target.x - source.x;
      const dy = target.y - source.y;
      const distance = Math.sqrt(dx * dx + dy * dy) || 1;
      const pull = ((distance - LINK_DISTANCE) / distance) * LINK_STRENGTH * alpha;
      // Split each spring by endpoint degree so hubs with many links stay stable.
      const ws = 1 / Math.max(1, source.degree);
      const wt = 1 / Math.max(1, target.degree);
      source.vx += dx * pull * ws; source.vy += dy * pull * ws;
      target.vx -= dx * pull * wt; target.vy -= dy * pull * wt;
    }
    for (const node of nodes) {
      node.vx -= node.x * GRAVITY * alpha;
      node.vy -= node.y * GRAVITY * alpha;
      node.vx *= 0.6;
      node.vy *= 0.6;
      if (node.fixed) { node.vx = 0; node.vy = 0; continue; }
      node.x += node.vx;
      node.y += node.vy;
    }
    alpha *= 0.977;
    return true;
  };

  return {
    nodes,
    links,
    byId,
    tick,
    reheat: (value = 0.3) => { alpha = Math.max(alpha, value); },
    get alpha() { return alpha; },
  };
};

const nodeRadius = (node) => 4 + Math.sqrt(node.degree) * 2;

const parseRgb = (color) => {
  const match = /rgba?\(([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(color ?? "");
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [30, 30, 30];
};

const mountGraph = (context, container, shell, requestClose, setChangeListener) => {
  let mode = "links";
  let loaded = false;
  let queryInput = "";
  let query = "";
  let notes = [];
  let sim = null;
  let neighbors = new Map();
  let hovered = null;
  let frame = 0;
  let reloadTimer = 0;
  let loadToken = 0;
  let disposed = false;
  // Keep the whole graph framed until the user pans, zooms, or drags.
  let autoFit = true;
  const camera = { x: 0, y: 0, k: 1 };

  const wrap = document.createElement("div");
  wrap.style.cssText = "position:relative;width:100%;overflow:hidden;touch-action:none;";
  const canvas = document.createElement("canvas");
  canvas.style.cssText = "position:absolute;inset:0;display:block;width:100%;height:100%;cursor:grab;";
  const status = document.createElement("div");
  status.style.cssText = "position:absolute;left:12px;bottom:10px;font-size:12px;opacity:0.6;pointer-events:none;";
  wrap.append(canvas, status);
  container.append(wrap);
  const ctx = canvas.getContext("2d");

  const size = { w: 0, h: 0, dpr: 1 };
  // The host container has a definite height in fullscreen panels; mirror it so the
  // canvas never feeds back into layout. Fall back to the visible viewport below the panel top.
  const resize = () => {
    const rect = container.getBoundingClientRect();
    const height = container.clientHeight > 100 ? container.clientHeight : Math.max(420, window.innerHeight - rect.top - 24);
    wrap.style.height = `${height}px`;
    size.w = Math.max(1, wrap.clientWidth);
    size.h = height;
    size.dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(size.w * size.dpr);
    canvas.height = Math.round(size.h * size.dpr);
    if (autoFit) fit();
    requestDraw();
  };

  const toWorld = (sx, sy) => ({ x: (sx - size.w / 2 - camera.x) / camera.k, y: (sy - size.h / 2 - camera.y) / camera.k });

  const fit = () => {
    if (!sim || !sim.nodes.length) return;
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    for (const node of sim.nodes) {
      minX = Math.min(minX, node.x); maxX = Math.max(maxX, node.x);
      minY = Math.min(minY, node.y); maxY = Math.max(maxY, node.y);
    }
    const w = Math.max(maxX - minX, 1) + 80;
    const h = Math.max(maxY - minY, 1) + 80;
    camera.k = Math.min(2, Math.max(MIN_ZOOM, Math.min(size.w / w, size.h / h)));
    camera.x = -((minX + maxX) / 2) * camera.k;
    camera.y = -((minY + maxY) / 2) * camera.k;
    requestDraw();
  };

  const hitTest = (sx, sy) => {
    if (!sim) return null;
    const p = toWorld(sx, sy);
    let best = null;
    let bestD = Infinity;
    for (const node of sim.nodes) {
      const r = nodeRadius(node) + 4 / camera.k;
      const d = (node.x - p.x) ** 2 + (node.y - p.y) ** 2;
      if (d <= r * r && d < bestD) { best = node; bestD = d; }
    }
    return best;
  };

  const matches = (node) => !query || node.label.toLowerCase().includes(query);

  const draw = () => {
    frame = 0;
    if (disposed || !ctx) return;
    const moving = sim ? sim.tick() : false;
    if (moving && autoFit) fit();
    const text = getComputedStyle(container).color;
    const [r, g, b] = parseRgb(text);
    const dark = (r * 299 + g * 587 + b * 114) / 1000 > 128;
    const noteColor = dark ? "#9aa4b8" : "#6b7385";
    const tagColor = "#16a06e";
    const accent = "#8b5cf6";
    const edge = `rgba(${r},${g},${b},`;

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!sim) return;
    const { dpr } = size;
    const ox = size.w / 2 + camera.x;
    const oy = size.h / 2 + camera.y;
    ctx.setTransform(dpr * camera.k, 0, 0, dpr * camera.k, dpr * ox, dpr * oy);

    const focus = hovered ? neighbors.get(hovered.id) : null;
    const lit = (node) => (focus ? node === hovered || focus.has(node.id) : matches(node));

    ctx.lineWidth = 1 / camera.k;
    for (const { source, target } of sim.links) {
      const on = focus ? source === hovered || target === hovered : matches(source) && matches(target);
      ctx.strokeStyle = on && focus ? accent : `${edge}${on ? 0.28 : 0.06})`;
      ctx.beginPath();
      ctx.moveTo(source.x, source.y);
      ctx.lineTo(target.x, target.y);
      ctx.stroke();
    }
    for (const node of sim.nodes) {
      ctx.globalAlpha = lit(node) ? 1 : 0.15;
      ctx.fillStyle = node === hovered ? accent : node.kind === "tag" ? tagColor : noteColor;
      ctx.beginPath();
      ctx.arc(node.x, node.y, nodeRadius(node), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = "12px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const showAll = camera.k >= 1;
    for (const node of sim.nodes) {
      const isFocus = focus && (node === hovered || focus.has(node.id));
      if (!(isFocus || (showAll && lit(node)))) continue;
      ctx.globalAlpha = isFocus || !focus ? 0.9 : 0.3;
      ctx.fillStyle = text;
      const lx = ox + node.x * camera.k;
      const ly = oy + (node.y + nodeRadius(node)) * camera.k + 3;
      if (lx < -100 || lx > size.w + 100 || ly < -20 || ly > size.h + 20) continue;
      const label = node.label.length > 24 ? `${node.label.slice(0, 23)}…` : node.label;
      ctx.fillText(label, lx, ly);
    }
    ctx.globalAlpha = 1;
    if (moving) requestDraw();
  };

  function requestDraw() {
    if (!frame && !disposed) frame = requestAnimationFrame(draw);
  }

  const updateChrome = () => {
    const linkCount = sim ? sim.links.length : 0;
    shell.set({
      header: {
        title: "Graph View",
        description: `${notes.length} notes · ${linkCount} ${mode === "tags" ? "edges" : "links"}`,
        actions: [{ id: "fit", label: "Fit" }, { id: "refresh", label: "Refresh" }],
      },
      toolbar: [
        { type: "search", key: "q", placeholder: "Filter by title", value: queryInput },
        {
          type: "tabs",
          key: "mode",
          value: mode,
          options: [{ value: "links", label: "Links" }, { value: "tags", label: "Links + tags" }],
        },
      ],
      empty: loaded && !notes.length ? { title: "No notes yet", description: "Create notes and link them with the /note command to see them here." } : null,
      onAction: (id) => {
        if (id === "fit") { autoFit = true; fit(); }
        if (id === "refresh") void load();
      },
      onChange: (key, value) => {
        // Host toolbar controls are controlled inputs: echo the value back through shell.set.
        if (key === "q") {
          queryInput = String(value ?? "");
          query = queryInput.trim().toLowerCase();
          updateChrome();
          requestDraw();
        }
        if (key === "mode" && value !== mode) { mode = value === "tags" ? "tags" : "links"; rebuild(); }
      },
    });
  };

  const rebuild = () => {
    const previous = new Map(sim ? sim.nodes.map((node) => [node.id, node]) : []);
    const fresh = !sim;
    sim = createSimulation(buildGraph(notes, { includeTags: mode === "tags" }), previous);
    neighbors = new Map(sim.nodes.map((node) => [node.id, new Set()]));
    for (const { source, target } of sim.links) {
      neighbors.get(source.id).add(target.id);
      neighbors.get(target.id).add(source.id);
    }
    hovered = null;
    if (drag?.node) {
      drag.node = sim.byId.get(drag.node.id) ?? null;
      if (drag.node) drag.node.fixed = true;
    }
    if (fresh) {
      const started = performance.now();
      for (let i = 0; i < 150 && performance.now() - started < WARMUP_BUDGET_MS && sim.tick(); i += 1);
      fit();
    }
    status.textContent = "";
    updateChrome();
    requestDraw();
  };

  const load = async () => {
    const token = ++loadToken;
    status.textContent = "Loading notes…";
    try {
      const isStale = () => disposed || token !== loadToken;
      const result = await loadAllNotes(context.notes, (count, total) => {
        if (!isStale()) status.textContent = `Loading notes… ${count}/${total}`;
      }, isStale);
      if (!result || isStale()) return;
      notes = result;
      loaded = true;
      rebuild();
    } catch (error) {
      if (disposed || token !== loadToken) return;
      status.textContent = `Could not load notes: ${error?.message ?? error}`;
    }
  };

  const scheduleReload = () => {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => { void load(); }, RELOAD_DELAY_MS);
  };

  // Pointer handling: drag nodes, pan the canvas, pinch or wheel to zoom, click a note to open it.
  const pointers = new Map();
  let drag = null;
  let pinch = null;
  const localPoint = (event) => {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const zoomAt = (sx, sy, factor) => {
    autoFit = false;
    const k = Math.min(6, Math.max(MIN_ZOOM, camera.k * factor));
    const before = toWorld(sx, sy);
    camera.k = k;
    camera.x = sx - size.w / 2 - before.x * k;
    camera.y = sy - size.h / 2 - before.y * k;
    requestDraw();
  };

  const onPointerDown = (event) => {
    if (event.button !== 0) return;
    if (pointers.size >= 2) return;
    canvas.setPointerCapture?.(event.pointerId);
    const p = localPoint(event);
    pointers.set(event.pointerId, p);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1 };
      if (drag?.node) drag.node.fixed = false;
      drag = null;
      return;
    }
    const node = hitTest(p.x, p.y);
    drag = { node, start: p, last: p, moved: false };
    autoFit = false;
    if (node) { node.fixed = true; sim.reheat(0.2); }
    canvas.style.cursor = "grabbing";
  };

  const onPointerMove = (event) => {
    const p = localPoint(event);
    if (pointers.has(event.pointerId)) pointers.set(event.pointerId, p);
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const distance = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, distance / pinch.distance);
      pinch.distance = distance;
      return;
    }
    if (!drag) {
      const node = hitTest(p.x, p.y);
      if (node !== hovered) { hovered = node; requestDraw(); }
      canvas.style.cursor = node ? "pointer" : "grab";
      return;
    }
    if (Math.hypot(p.x - drag.start.x, p.y - drag.start.y) > 4) drag.moved = true;
    if (drag.node) {
      const w = toWorld(p.x, p.y);
      drag.node.x = w.x;
      drag.node.y = w.y;
      hovered = drag.node;
      sim.reheat(0.2);
    } else {
      camera.x += p.x - drag.last.x;
      camera.y += p.y - drag.last.y;
    }
    drag.last = p;
    requestDraw();
  };

  const onPointerUp = (event) => {
    pointers.delete(event.pointerId);
    if (pinch) { if (pointers.size < 2) pinch = null; return; }
    const current = drag;
    drag = null;
    canvas.style.cursor = "grab";
    if (!current) return;
    if (current.node) current.node.fixed = false;
    if (current.node && !current.moved && current.node.kind === "note") void openNote(current.node.id);
    if (current.node && !current.moved && current.node.kind === "tag") {
      hovered = current.node;
      requestDraw();
    }
  };

  // A cancelled gesture (e.g. the OS took over a touch) never counts as a click.
  const onPointerCancel = (event) => {
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = null;
    if (drag?.node) drag.node.fixed = false;
    drag = null;
    canvas.style.cursor = "grab";
  };

  const onWheel = (event) => {
    event.preventDefault();
    const p = localPoint(event);
    zoomAt(p.x, p.y, Math.exp(-event.deltaY * 0.0015));
  };

  const onLeave = () => { if (!drag && hovered) { hovered = null; requestDraw(); } };

  // Open first so a failed open (e.g. the note was deleted) keeps the graph visible.
  const openNote = async (noteId) => {
    try {
      await context.ui.openNote(noteId);
    } catch (error) {
      status.textContent = `Could not open note: ${error?.message ?? error}`;
      return;
    }
    try { await requestClose(); } catch { /* panel may already be closing */ }
  };

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerCancel);
  canvas.addEventListener("pointerleave", onLeave);
  canvas.addEventListener("wheel", onWheel, { passive: false });
  canvas.addEventListener("dblclick", () => { autoFit = true; fit(); });
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
  observer?.observe(container);
  window.addEventListener("resize", resize);

  setChangeListener(scheduleReload);

  updateChrome();
  resize();
  void load();

  return () => {
    disposed = true;
    clearTimeout(reloadTimer);
    if (frame) cancelAnimationFrame(frame);
    observer?.disconnect();
    window.removeEventListener("resize", resize);
    setChangeListener(null);
    wrap.remove();
    // Drop workspace content so nothing large outlives the panel.
    notes = [];
    sim = null;
    neighbors = new Map();
    canvas.width = 0;
    canvas.height = 0;
  };
};

// The host keeps event subscriptions until the plugin is disabled, so subscribe once
// per activation and forward to whichever panel is currently mounted.
export const subscribeToChanges = (context) => {
  let listener = null;
  const notify = () => listener?.();
  const handlers = {
    "note.created": notify,
    "note.updated": notify,
    "note.deleted": notify,
    // Synced fires on every focus and timer; reload only when something changed.
    "workspace.synced": (payload) => { if (payload?.changed || payload?.bootstrapped) notify(); },
  };
  const disposers = Object.entries(handlers)
    .map(([name, handler]) => context.events?.on?.(name, handler))
    .filter((dispose) => typeof dispose === "function");
  return {
    setListener: (next) => { listener = next; },
    dispose: () => { listener = null; for (const dispose of disposers) dispose(); },
  };
};

export default {
  activate(context) {
    const changes = subscribeToChanges(context);
    const disposePanel = context.ui.panels.register({
      id: PANEL_ID,
      title: "Graph View",
      purpose: "dashboard",
      presentation: "fullscreen",
      mount(container, { shell, requestClose }) {
        return mountGraph(context, container, shell, requestClose, changes.setListener);
      },
    });
    const disposeCommand = context.commands.register({
      id: "open-graph-view",
      title: "Open graph view",
      run: () => context.ui.panels.open(PANEL_ID),
    });
    return () => {
      disposeCommand();
      disposePanel();
      changes.dispose();
    };
  },
};
