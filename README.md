# EdgeEver Graph View

Obsidian-style graph view plugin for [EdgeEver](https://github.com/tianma-if/edgeever).

- Notes are nodes; links made with EdgeEver's note-link command (`#memo=` links) are edges.
- `Links + tags` mode also draws tag nodes (green) connected to their notes.
- Node size grows with the number of connections. Unlinked notes still appear.
- Hover a node to highlight its neighbours. Click a note node to close the panel and open the note.
- Drag nodes, drag the background to pan, scroll or pinch to zoom, double-click to fit.
- `Filter by title` dims notes whose title does not match.
- The graph reloads by itself when notes are created, edited, or deleted while it is open.

Runs on EdgeEver Web and desktop (the native Android/iOS apps do not run plugins).

## Files

- `manifest.json`, `main.js`: the plugin bundle (single-file ESM, no dependencies, no build step).
- `main.test.js`: unit tests for link parsing, graph building, paging, layout, and registration (`bun test`).

## Install

EdgeEver installs plugins from a public GitHub repository release or from a manifest URL
(Plugin marketplace page, `GitHub repository or manifest URL` field).

- GitHub: publish a release whose tag matches `version` in `manifest.json`, with `manifest.json` and `main.js` attached.
- Manifest URL: serve `manifest.json` and `main.js` from the same HTTPS directory with CORS enabled.

After installing, turn the plugin on, then open it from the plugin (puzzle) menu: `Graph View`.

## Permissions

`notes:read`, `ui:commands`, `ui:panels`, `ui:navigation`. The plugin only reads notes; it never writes, deletes, or calls the network.

## Tested

Against a local EdgeEver development instance (upstream commit `e876a87`, 2026-11-28) with Playwright + Chrome:
install by manifest URL, enable, open the panel, hover, title filter, `Links + tags`, click-to-open note, light and dark themes.
