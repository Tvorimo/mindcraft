# Design

## Context

See [proposal.md](proposal.md) for motivation and [the documentation delta](specs/schematic-execution/spec.md) for observable requirements. This design uses only [input.md](input.md) and [discovery.md](discovery.md) as project-content sources; the discovery findings are reported observations, not newly inspected source or newly executed tests.

The guide already covers commands, settings, modes, orientation, anchors, preview, recovery, and stopping. The work adds a scenario-oriented layer rather than replacing the reference. Its doc-contract test currently parser-checks a dedicated seven-example list and separately enforces settings rows/bounds, settings-reference consistency, safety/recovery language, and public-documentation exclusions.

The central ambiguity is that the brief uses “chat equivalents” for several different interfaces. Discovery establishes a small deterministic build/continue parser, broader registered actions, model-mediated conversation, and operation-bound consent replies. Design is necessary to resolve those distinctions before writing examples.

## Goals / Non-Goals

**Goals:**
- Make each scenario usable without inventing unsupported command strings or implying extra runtime guarantees.
- Keep direct examples executable against the existing parser and make scenario coverage regressions observable in the existing doc-contract suite.
- Deliver five cohesive, independently verifiable slices; each changes the guide and its coupled tests together.

**Non-Goals:**
- No changes to runtime commands, parsers, consent, placement, continuation, settings, schematic assets, dependencies, schemas, or runner registration.
- No automatic resource acquisition, guaranteed inventory/chest observations, new natural-language grammar, or altered material accounting.
- No developer setup duplication, changes to other guides, broad test refactors, branch merges, archive operations, ignore-policy changes, or push.

## Decisions

### 1. Extend the canonical guide with scenarios, not a second reference

Add clearly labeled cookbook subsections to [schematics/USER_GUIDE.md](../../../schematics/USER_GUIDE.md), adjacent to or linked from the relevant existing reference. Organize by discovery/materials, placement/safety, coordinates/anchors, recovery, and a final end-to-end dialogue. Reuse existing definitions and cross-links rather than copying settings tables or developer setup.

Before editing each slice, implementation reads only the relevant existing command metadata/parser/reference to confirm exact signatures; specifically [actions.js](../../../src/agent/commands/actions.js), [schematic-request.js](../../../src/agent/commands/schematic-request.js), and the query registration where relevant. This read-only confirmation is part of each delivery slice, not an open-ended discovery task or authorization to modify source. Choose copy-pasteable example tokens consistently and tell readers to substitute exact catalog selections; do not invent a guaranteed pack installed on every machine.

Alternative: a separate cookbook document would duplicate authoritative safety/reference material and expand the maintenance surface. Rejected.

### 2. Label four distinct interaction surfaces

| Surface | Presentation and validation |
| --- | --- |
| Direct parser-covered chat | Keep the dedicated parser-checked example section; use exact bang pack/name tokens or the addressed single pack/name token, supported modes/directions/controls, and complete coordinates only. |
| Registered action interface | Label action examples explicitly and use the actual metadata-supported invocation/parameter representation. Format, clear-site intent, and policy overrides belong here when supported, never on direct-parser strings. |
| Consent reply | Show a yes/no response only after its relevant prompt; describe requester/current-operation binding and expiry rather than attaching replies as build arguments. |
| Model-mediated dialogue | Place outside the parser-example extraction section and label illustrative, non-deterministic replies; discovery, material checks, and free-form continuation are not new parser matches. |

Preview supports exact pack/name and optional format, not orientation. Satisfy the brief's orientation/format intent with a format-aware material preview paired with a supported oriented build; do not add an orientation argument to preview. Use Andy, continue the last schematic as the deterministic addressed recovery example. Andy, continue building, if retained for familiarity, belongs only in labeled LLM dialogue.

Alternative: one undifferentiated list of friendly-looking requests would hide the grammar/action mismatch and make parser checks misleading. Rejected.

### 3. Demonstrate safety as a sequence, not a flag shortcut

Give delicate, raise, balanced, grading, and destructive a concrete terrain/player scenario plus an accepted example. Retain the existing mode-specific bounds and safety descriptions, use named balanced/grading controls only where the interface supports them, and explain precedence as explicit named option → local setting → built-in default. Preserve default delicate and continuation ask and all existing settings contracts.

Show clear-site action intent followed by separate approve/decline prompt branches, limited to the reviewed plant allowlist; consent is one-time, requester/current-operation bound, and expires after 30 seconds. State that no, expiry, stale replies, and interruption do not proceed. Destructive rebuild requires explicit mode selection and separate one-shot approval; an inherited destructive default or unrelated yes does not establish intent. Balanced clearing is not general demolition permission.

Alternative: shorten destructive and clear-site into a generic “yes permits clearing” example. Rejected because it erases distinct authorizations.

### 4. Preserve spatial and recovery semantics in examples

Provide full finite x/y/z targets with negative values and explain one-time flooring. Cover all four cardinal directions; north is authored identity/default and rotation is independent of the bot's facing. Contrast an authored [MindcraftAnchor](../../../schematics/USER_GUIDE.md:161) pivot targeting the requested point with an unanchored transformed grid minimum, without inventing an anchor-setting command or changing declared grid dimensions.

Recovery examples use remembered site/selection and an explicit request. Describe all four policies: ask is default; allow still needs a request; deny/off refuse or disable remembered continuation. Demonstrate any policy override through the registered action, not an added bang-string argument. Show interruption recovery separately from [!stop](../../../src/agent/commands/actions.js:347), which cancels current activity and invalidates pending recovery; do not promise a stop-then-continue success sequence.

Alternative: align targets with the bot's facing or treat allow as auto-resume. Rejected because both contradict the discovered contracts.

### 5. Evolve doc-contract checks alongside every slice

Change only [test/schematic/user-guide.test.mjs](../../../test/schematic/user-guide.test.mjs) with the guide. In the foundation slice, replace the brittle exact-seven assumption with explicit expected-example semantics/coverage and parser validation of every extracted direct example; retain existing examples and assertions. Include at least one newly supported direct example there so the harness change ships with observable guide value.

Subsequent slices add scoped assertions for their scenario sections and validate direct request details where applicable. Do not accept keyword presence anywhere in the document as proof of a worked scenario. Keep illustrative dialogue outside direct parsing, test its required workflow stages/editorial boundaries without asserting exact model wording, and preserve existing settings, bounds, safety, recovery, and exclusions. Reuse the existing test framework; no generated manifest, fixture pipeline, local override, or new runner is required.

Use npm run test:schematic && npm run test:ownership after every slice. This is the discovered acceptance command; it also checks the ownership boundary. Do not claim those suites ran during planning.

Alternative: freeze the count at a new arbitrary number, remove parser validation, or check only headings. Rejected because each can mask example drift or false coverage.

### 6. Keep planning and Git hygiene bounded

The current user request explicitly supersedes the brief's feature/schematic-runtime handoff and no-staging/no-commit directions, and discovery's no-commit boundary applied to that earlier phase. This phase stays on feature/expand-user-guide-examples, validates and commits only this change's planning inputs/metadata and generated artifacts, preserves unstaged [settings.js](../../../settings.js), and does not implement or push.

Because local exclusions hide OpenSpec, explicitly stage only this change's files if necessary before the requested directory-level staging command; do not force-add the entire ignored tree or stage old specs/archives. Keep the existing exclusion policy. Implementation later remains limited to the two approved documentation/test targets, with no branch-switch/merge or archive task smuggled into this plan.

Alternative: remove the exclusion, force-stage the entire planning tree, or follow the older branch instruction. Rejected because these would stage unrelated material or violate current authorization.

## Risks / Trade-offs

- Grammar/action mismatch → Keep labeled surfaces and parser validation; confirm action signatures read-only while implementing their examples, without expanding runtime scope.
- Free-form resource dialogue looks like a guaranteed API → Label responses illustrative and conditional on actual inventory/access observations; distinguish requirements preview from resource sufficiency.
- Documentation tests couple to formatting → Preserve one deliberate direct-example extraction section and assert semantic coverage, not incidental prose counts or exact dialogue wording.
- Safety claims drift while adding convenience examples → Retain existing statements and add explicit declined/expired/stale/interrupted consent and stop/recovery checks.
- Planning has not reread main specs or runtime source by user constraint → Add documentation requirements to the existing discovered capability without replacing unseen requirements; implementers confirm exact command syntax against existing source before editing examples.
- Broad acceptance suites may expose pre-existing failures → Report the failing command and scope; do not change runtime/settings to make a documentation feature pass.
- Ignored planning files and unrelated WIP → Use an explicit change-file staging allowlist, inspect the staged paths, and compare the pre/post settings diff before finalizing.

## Migration Plan

No data migration or deployment change is needed. Execute the foundation slice first, then placement, spatial, and recovery slices, then integrate the natural dialogue and editorial coverage. Every slice updates both approved files and passes the discovered acceptance command before the next consumes it. There are no new configuration/review inputs requiring separate producer tasks. Roll back only feature-owned guide/test edits if needed; never reset unrelated settings work.
