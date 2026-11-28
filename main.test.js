import { describe, expect, test } from "bun:test";
import plugin, { buildGraph, collectLinkIds, createSimulation, loadAllNotes, parseMemoLinkHref } from "./main.js";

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
});
