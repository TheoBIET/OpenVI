# Plan

What is left to build, from the handoff, the design critique of 2026-11-28 (23/40) and a comparison with RageForge and
CodeWalker. Each item ends on its own branch and, when it is a feature, its own version. Out of scope: editing game
files, decryption, Bink playback, a command line tool.

## 1. Critique fixes

- [x] Values that can be selected and copied (hash, offset, path); copy path and reveal after an export
- [x] Keyboard and assistive technology: tab list, tree, live status, global shortcuts
- [x] One route per section (history, selection, filter kept), grouped tabs with hints
- [x] Shared error panel and explicit empty states
- [x] One type scale, one primary action per view, one selection style; flat floating panels in the world view
- [ ] Cancel long scans and exports; cost stated before a long action
- [x] Sortable columns and a visible search in the explorer

## 2. Viewers (RageForge)

- [x] Hex viewer
- [x] Bink 2 headers
- [x] Shaders: effects, techniques, programs and what they declare
- [ ] Shaders: disassembly
- [ ] Categories beside archives
- [x] Context menu

## 3. World and map (CodeWalker)

- [ ] Roads and path nodes
- [ ] Navigation meshes
- [ ] Collisions
- [ ] Lights
- [ ] Height map and sector grid
- [ ] Interiors as 3D scenes
- [ ] The game's LOD hierarchy
- [ ] Weather and time cycle
- [ ] Select an entity in the world; saved places; render modes

## 4. Sections

- [ ] Wardrobe items, weapon finishes
- [ ] Whole cutscenes
- [ ] Audio names
- [ ] Vehicle comparison and batch export
- [ ] Texture channels and mips
- [x] Names by hash

## 5. Exports

- [ ] DDS and whole texture dictionaries
- [ ] Batch export of a filtered list
- [ ] Metadata as JSON
- [ ] Captures of the 3D view

## 6. Data mining

- [ ] Differences between game versions
- [ ] Search by type, size, hash, pattern; search in contents
- [ ] What uses a texture
- [ ] Archive statistics
- [x] Hash calculator
- [ ] Content nothing references

## 7. Quality

- [x] Frontend tests (pure modules, `node --test`)
- [ ] Code signing (needs certificates from the maintainer)
