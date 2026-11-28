import { describe, expect, test } from "bun:test";
import plugin, { buildGraph, collectLinkIds, createSimulation, loadAllNotes, parseMemoLinkHref, subscribeToChanges } from "./main.js";

const note = (id, extra = {}) => ({ id, title: id, excerpt: "", tags: [], contentMarkdown: "", contentJson: { type: "doc", content: [] }, ...extra });

describe("parseMemoLinkHref", () => {
  test("reads memo ids and normalizes bare 32-hex ids", () => {
    expect(parseMemoLinkHref("#memo=memo_abc")).toBe("memo_abc");
    expect(parseMemoLinkHref("https://x.dev/app#memo=memo_abc")).toBe("memo_abc");
    expect(parseMemoLinkHref(`#memo=${"a".repeat(32)}`)).toBe(`memo_${"a".repeat(32)}`);
    expect(parseMemoLinkHref("https://example.com")).toBeNull();
    expect(parseMemoLinkHref("#memo=")).toBeNull();
    expect(parseMemoLinkHref(null)).toBeNull();
  });
});

describe("collectLinkIds", () => {
  test("collects links from editor JSON marks and Markdown, without self links", () => {
    const n = note("memo_a", {
      contentJson: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "b", marks: [{ type: "link", attrs: { href: "#memo=memo_b" } }] }] }],
      },
      contentMarkdown: "see [c](#memo=memo_c) and [me](#memo=memo_a) and [b again](#memo=memo_b)",
    });
    expect(collectLinkIds(n).sort()).toEqual(["memo_b", "memo_c"]);
  });

  test("ignores links quoted in code and stops at backslashes", () => {
    const n = note("memo_a", {
      contentMarkdown: "```\n[x](#memo=memo_fenced)\n```\ninline `#memo=memo_inline` and {\"href\":\"#memo=memo_json\\\"}",
    });
    expect(collectLinkIds(n)).toEqual(["memo_json"]);
  });
});

describe("buildGraph", () => {
  const notes = [
    note("memo_a", { tags: ["x"], contentMarkdown: "[b](#memo=memo_b) [gone](#memo=memo_missing)" }),
    note("memo_b", { tags: ["x", "y"], contentMarkdown: "[a](#memo=memo_a)" }),
    note("memo_c"),
  ];

  test("links existing notes once, drops dangling links, keeps orphans", () => {
    const graph = buildGraph(notes);
    expect(graph.nodes.map((n) => n.id)).toEqual(["memo_a", "memo_b", "memo_c"]);
    expect(graph.links).toEqual([{ source: "memo_a", target: "memo_b" }]);
    expect(graph.nodes.find((n) => n.id === "memo_c").degree).toBe(0);
  });

  test("adds tag nodes when requested", () => {
    const graph = buildGraph(notes, { includeTags: true });
    expect(graph.nodes.filter((n) => n.kind === "tag").map((n) => n.label)).toEqual(["#x", "#y"]);
    expect(graph.links.length).toBe(4);
  });

  test("skips blank tags", () => {
    const graph = buildGraph([note("memo_a", { tags: ["", "  ", "ok"] })], { includeTags: true });
    expect(graph.nodes.filter((n) => n.kind === "tag").map((n) => n.label)).toEqual(["#ok"]);
  });

  test("labels untitled notes from the excerpt", () => {
    const graph = buildGraph([note("memo_u", { title: "  ", excerpt: "hello world" }), note("memo_v", { title: null })]);
    expect(graph.nodes.map((n) => n.label)).toEqual(["hello world", "Untitled"]);
  });
});

describe("loadAllNotes", () => {
  test("pages until nextOffset is null", async () => {
    const all = Array.from({ length: 450 }, (_, i) => note(`memo_${i}`));
    const calls = [];
    const api = {
      queryContent: async ({ limit, offset }) => {
        calls.push(offset);
        const notes = all.slice(offset, offset + limit);
        return { notes, totalCount: all.length, nextOffset: offset + notes.length < all.length ? offset + notes.length : null };
      },
    };
    const loaded = await loadAllNotes(api);
    expect(loaded.length).toBe(450);
    expect(calls).toEqual([0, 200, 400]);
  });

  test("drops duplicates when offsets shift between pages", async () => {
    const pages = [[note("memo_a"), note("memo_b")], [note("memo_b"), note("memo_c")]];
    const api = { queryContent: async ({ offset }) => ({ notes: pages[offset / 2], totalCount: 3, nextOffset: offset === 0 ? 2 : null }) };
    expect((await loadAllNotes(api)).map((n) => n.id)).toEqual(["memo_a", "memo_b", "memo_c"]);
  });

  test("stops paging once the load is stale", async () => {
    let calls = 0;
    let stale = false;
    const api = { queryContent: async ({ offset }) => { calls += 1; stale = true; return { notes: [note(`memo_${offset}`)], totalCount: 9, nextOffset: offset + 1 }; } };
    expect(await loadAllNotes(api, undefined, () => stale)).toBeNull();
    expect(calls).toBe(1);
  });

  test("stops when the host does not advance", async () => {
    const api = { queryContent: async () => ({ notes: [note("memo_a")], totalCount: 9, nextOffset: 0 }) };
    expect((await loadAllNotes(api)).length).toBe(1);
  });
});

describe("createSimulation", () => {
  test("settles with linked nodes closer than unlinked ones", () => {
    const graph = buildGraph([
      note("memo_a", { contentMarkdown: "[b](#memo=memo_b)" }),
      note("memo_b"),
      note("memo_c"),
    ]);
    const sim = createSimulation(graph);
    let ticks = 0;
    while (sim.tick() && ticks < 5000) ticks += 1;
    expect(ticks).toBeLessThan(5000);
    const [a, b, c] = sim.nodes;
    const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
    expect(dist(a, b)).toBeLessThan(dist(a, c));
    for (const n of sim.nodes) expect(Number.isFinite(n.x) && Number.isFinite(n.y)).toBe(true);
  });

  const settle = (sim) => { let t = 0; while (sim.tick() && t < 5000) t += 1; return t; };
  const extent = (sim) => {
    const xs = sim.nodes.map((n) => n.x);
    const ys = sim.nodes.map((n) => n.y);
    return Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  };

  test("stays bounded with a 100-link hub note", () => {
    const leaves = Array.from({ length: 100 }, (_, i) => note(`memo_${i}`));
    const hub = note("memo_hub", { contentMarkdown: leaves.map((l) => `[x](#memo=${l.id})`).join(" ") });
    const sim = createSimulation(buildGraph([hub, ...leaves]));
    expect(settle(sim)).toBeLessThan(5000);
    for (const n of sim.nodes) expect(Number.isFinite(n.x) && Number.isFinite(n.y)).toBe(true);
    expect(extent(sim)).toBeLessThan(10000);
  });

  test("stays bounded when one tag covers 2000 notes", () => {
    const notes = Array.from({ length: 2000 }, (_, i) => note(`memo_${i}`, { tags: ["big"] }));
    const graph = buildGraph(notes, { includeTags: true });
    const tag = graph.nodes.find((n) => n.kind === "tag");
    // Skip the O(n^2) layout here; one tick is enough to see whether the hub explodes.
    const sim = createSimulation({ nodes: [tag, ...graph.nodes.slice(0, 300)], links: graph.links.slice(0, 300) });
    settle(sim);
    for (const n of sim.nodes) expect(Number.isFinite(n.x) && Number.isFinite(n.y)).toBe(true);
    expect(extent(sim)).toBeLessThan(20000);
  });

  test("ignores non-finite previous positions", () => {
    const sim = createSimulation(buildGraph([note("memo_a")]), new Map([["memo_a", { x: NaN, y: Infinity }]]));
    expect(Number.isFinite(sim.nodes[0].x) && Number.isFinite(sim.nodes[0].y)).toBe(true);
  });

  test("keeps previous positions on rebuild", () => {
    const graph = buildGraph([note("memo_a")]);
    const sim = createSimulation(graph, new Map([["memo_a", { x: 12, y: -7 }]]));
    expect([sim.nodes[0].x, sim.nodes[0].y]).toEqual([12, -7]);
  });
});

describe("plugin", () => {
  test("registers a fullscreen panel and an open command, and disposes both", () => {
    const disposed = [];
    let panel;
    let command;
    const context = {
      ui: { panels: { register: (p) => { panel = p; return () => disposed.push("panel"); }, open: () => {} } },
      commands: { register: (c) => { command = c; return () => disposed.push("command"); } },
    };
    const dispose = plugin.activate(context);
    expect(panel.id).toBe("graph-view");
    expect(panel.presentation).toBe("fullscreen");
    expect(command.id).toBe("open-graph-view");
    dispose();
    expect(disposed.sort()).toEqual(["command", "panel"]);
  });

  test("subscribes to events once per activation and filters empty syncs", () => {
    const handlers = {};
    let unsubscribed = 0;
    let panel;
    const context = {
      ui: { panels: { register: (p) => { panel = p; return () => {}; }, open: () => {} } },
      commands: { register: () => () => {} },
      events: { on: (name, handler) => { handlers[name] = handler; return () => { unsubscribed += 1; }; } },
    };
    const dispose = plugin.activate(context);
    expect(Object.keys(handlers).sort()).toEqual(["note.created", "note.deleted", "note.updated", "workspace.synced"]);
    expect(typeof panel.mount).toBe("function");
    dispose();
    expect(unsubscribed).toBe(4);
  });

  test("forwards note changes and only non-empty syncs to the mounted panel", () => {
    const handlers = {};
    const changes = subscribeToChanges({ events: { on: (name, handler) => { handlers[name] = handler; return () => {}; } } });
    let calls = 0;
    changes.setListener(() => { calls += 1; });
    handlers["workspace.synced"]({ bootstrapped: false, changed: 0 });
    expect(calls).toBe(0);
    handlers["workspace.synced"]({ bootstrapped: false, changed: 2 });
    handlers["note.updated"]({ note: {} });
    expect(calls).toBe(2);
    changes.setListener(null);
    handlers["note.deleted"]({ noteId: "x" });
    expect(calls).toBe(2);
  });
});
