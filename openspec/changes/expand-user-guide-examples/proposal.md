# Proposal

## Why

Players need a practical, scenario-oriented cookbook that connects the existing schematic reference to discovery, safe placement, recovery, and natural dialogue. Examples must distinguish deterministic chat parsing from registered actions and model-mediated conversation so that convenience does not imply unsupported syntax or weaker consent.

## What Changes

- Expand [schematics/USER_GUIDE.md](../../../schematics/USER_GUIDE.md) with discovery and survival-material checks, all five placement modes, complete coordinates and cardinal directions, authored anchors, explicit continuation, stopping, and a realistic multi-turn agent workflow.
- Separate directly parsed examples, registered action parameters, consent replies, and illustrative LLM dialogue; correct ambiguous requests rather than extending the runtime grammar.
- Extend [test/schematic/user-guide.test.mjs](../../../test/schematic/user-guide.test.mjs) alongside each cookbook slice to validate coverage and accepted command forms, replacing the fixed seven-example assumption without weakening existing contracts.
- Preserve the crisp player-facing tone, all existing settings and safety constraints, and the documentation/doc-contract-test-only boundary.

## Capabilities

### New Capabilities

None. This change adds no runtime capability.

### Modified Capabilities

- schematic-execution: Add scenario-based documentation contracts for the command/action/chat boundary, safe placement, coordinates/anchors, recovery, and natural dialogue. The delta adds documentation requirements without replacing unseen existing requirement text or changing execution behavior.

## Impact

- Implementation is limited to [schematics/USER_GUIDE.md](../../../schematics/USER_GUIDE.md) and [test/schematic/user-guide.test.mjs](../../../test/schematic/user-guide.test.mjs); no new dependencies, runtime changes, settings edits, or build/runner changes.
- Acceptance uses the discovered command: npm run test:schematic && npm run test:ownership.
- Planning content is grounded only in [input.md](input.md) and [discovery.md](discovery.md). Source inspection requested by the brief is deferred to implementation's read-only contract checks, not treated as an additional planning source.
- Current user instructions supersede older Git directions in those documents: retain feature/expand-user-guide-examples, commit this change's planning artifacts, preserve the existing unstaged [settings.js](../../../settings.js) work and local exclusions, and do not implement, merge branches, archive, or push during planning.
