# Feature: Comprehensive Command & Dialogue Examples in `schematics/USER_GUIDE.md`
**Slug:** `expand-user-guide-examples`

## 1. Goal & Scope
Expand `schematics/USER_GUIDE.md` in `mindcraft-pr001-runtime` (documentation and doc-contract tests only; zero runtime behavior changes) so players and reviewers have a complete, practical reference of every supported command form, placement mode, coordinate/orientation syntax, continuation flow, and natural LLM dialogue workflow.

## 2. Requirements
1. **Complete Command & Chat Cookbook (`schematics/USER_GUIDE.md`):**
   - Inspect `src/agent/commands/actions.js` and `src/agent/commands/schematic-request.js` so every example matches the exact implemented grammar and parameters.
   - Add clear, copy-pasteable examples grouped by player scenario:
     - **Discovery & Survival Material Check:** `!listSchematics`, `!previewSchematicMaterials` (with orientation/format), and addressed chat equivalents.
     - **All 5 Placement Modes (`delicate`, `raise`, `balanced`, `grading`, `destructive`):** Concrete examples showing when to use each mode, how `clearSite` / `yes` / `no` consent works, and how `settings.js` defaults interact with per-command overrides.
     - **Coordinates, Cardinal Facing & Custom Anchors:** Explicit `x`, `y`, `z` coordinates (including negative coordinates), `north` / `south` / `east` / `west` orientation, and how `MindcraftAnchor` vs. grid-minimum targeting behaves.
     - **Continuation & Recovery:** Resuming an interrupted build (`!continueSchematic`, `Andy, continue building`, `ask` / `allow` / `deny` / `off` policies) and stopping cleanly (`!stop`).
     - **Natural LLM Agent Dialogue Workflow:** Show a realistic multi-turn player-to-agent conversation (e.g., asking the bot in plain language to check available packs, verify if materials in chests/inventory are enough, pick a safe mode on uneven ground, and build).
2. **Editorial & Test Standards:**
   - Keep tone crisp, practical, and free of internal Milestone numbers, debug logs, or OpenSpec terminology.
   - Run `npm run test:schematic && npm run test:ownership` (updating `test/schematic/user-guide.test.mjs` if needed) to verify all doc contracts pass.
3. **Branch & Git Hygiene (Do NOT Push):**
   - Commit cleanly on `feature/schematic-runtime` (if a temporary OpenSpec branch is created, fast-forward `feature/schematic-runtime` and delete the temporary branch), keep `openspec/`, `AGENTS.md`, and `tmp/` excluded via `.git/info/exclude`, archive locally without staging `openspec/`, and stop before any `git push`.
