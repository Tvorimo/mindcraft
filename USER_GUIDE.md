# Player Guide

This is the canonical player-facing guide for Mindcraft. Schematic builds use locally supplied compiled files and the registered named-parameter actions described here.

Placement mode, orientation, coordinates, and balanced-search controls are available as optional named parameters on the existing build action and in the corresponding model JSON command. Omitted values inherit local configuration or built-in defaults.

## Schematic setup and configuration

Place compiled schematics in the configured `SCHEMATICS_DIR` (or the local `tmp/schematics` directory). The runtime does not compile source packs or download schematic content for you. The eight placement settings below belong in `settings.js`; command-level named options, when supplied, override local settings, which override the built-in defaults. Omitted or `null` command options inherit, and a radius of `0` is valid.

| Setting | Built-in default | Accepted values |
| --- | --- | --- |
| `schematic_placement_mode` | `delicate` | `delicate`, `raise`, `balanced`; `destructive` is refused as not yet enabled |
| `schematic_continuation_policy` | `ask` | `ask`, `allow`, `deny`, `off` |
| `schematic_balanced_radius` | `4` | Integer `0`–`16` |
| `schematic_balanced_threshold` | `9` | Integer `1`–`4097`; strict full-grid mismatch threshold |
| `schematic_balanced_strategy` | `stepped` | `all`, `stepped`, `bisect` |
| `schematic_balanced_step` | `2` | Integer `1`–`16` |
| `schematic_balanced_policy` | `first_valid` | `first_valid`, `exhaustive` |
| `schematic_balanced_bisect_depth` | `2` | Integer `0`–`3` |

Example configuration:

```js
{
    "schematic_placement_mode": "balanced",
    "schematic_continuation_policy": "ask",
    "schematic_balanced_radius": 4,
    "schematic_balanced_threshold": 9,
    "schematic_balanced_strategy": "stepped",
    "schematic_balanced_step": 2,
    "schematic_balanced_policy": "first_valid",
    "schematic_balanced_bisect_depth": 2
}
```

Balanced mode is a one-operation intent to clear only reviewed vegetation after complete preflight and fresh exact-state checks; it does not authorize terrain or structure demolition, and type allowlisting cannot prove vegetation is natural. Delicate mode is the default fixed-origin choice: it places missing non-air cells only into air, retains exact existing states, and refuses occupied mismatches or occupied cells where the grid expects air. Delicate ignores legacy clearing intent and never digs, relocates, lays a foundation, or scaffolds. Raise keeps X/Z fixed and searches upward from the requested Y for the lowest safe site (at most 32 blocks higher). It can place a conservative dirt foundation only into verified air above stable ground, then places the full schematic in deterministic order. It refuses occupied/unknown sites, missing active dimension bounds, unsafe or unsupported states, intersecting entities, unreachable edits, and exhausted inspection limits before mutation. Raise never digs, grades terrain, clears a path, or uses arbitrary scaffolding; automatic recovery and reconstruction of a partially laid foundation are disabled. Destructive placement and multi-elevation terrain grading are deferred; invalid configuration is rejected rather than silently ignored.

## Player commands

Use `listSchematics` to discover exact compiled pack and schematic names. `previewSchematicMaterials` provides a non-destructive inventory preview. `buildSchematic` accepts the required exact `pack` and `name`, with optional `format`, `mode`, `orientation`, `x`/`y`/`z`, and balanced-search settings (`radius`, `threshold`, `strategy`, `step`, `selection`, and `bisectDepth`). The default target is the bot's floored position; explicit coordinates must be a complete finite triple and are floored once. Cardinal orientation is north (authored identity), east, south, or west; custom anchors and Offset are applied once before reporting the selected transformed grid minimum.

The usual model command uses named parameters, for example `{"name":"buildSchematic","params":{"pack":"my-pack","name":"hall","mode":"balanced","orientation":"east"}}`. For player chat, address the bot by its name: `Andy, build pack1/04_pagoda balanced facing east`. The concise equivalent is `!buildSchematic pack1 04_pagoda balanced east`. Replace `Andy` with the bot's actual name. Optional balanced-search settings and explicit coordinates use named assignments only, such as `radius=3` or `x=10 y=64 z=-4`; coordinates must be supplied as a complete finite triple. Do not use positional coordinate placeholders.

Continue the latest remembered schematic with `Andy, continue the last schematic` or `!continueSchematic`; continuation uses its remembered location and does not take guessed coordinates. These deterministic player-chat forms are normalized through the same named-parameter command validation used by the model JSON interface. Malformed recognized schematic requests are refused rather than sent to the model or partially parsed as a legacy command, and a request addressed to another known bot is not run locally. Unrelated supported legacy commands remain available.

## Placement choices and safety

Balanced search checks horizontal candidates within the configured circular radius at the requested fixed Y; it does not follow slopes or grade hillsides. `all` checks every integer offset, `stepped` checks only coordinate multiples of the configured step, and `bisect` samples disk-intersecting rectangles breadth-first. Bisect chooses the in-circle integer point nearest each rectangle midpoint (ties by X then Z), deduplicates candidates, and stops at the configured depth or when both rectangle spans are no larger than the step. Depth `0` checks only the anchor. Stepped and bisect are sampling strategies, so they can miss a safe site between sampled candidates.

Candidates are ordered by squared distance from the anchor, then X, then Z. `first_valid` selects the first fully inspected candidate; `exhaustive` selects the candidate with the fewest full-grid mismatches, keeping generation order on ties and stopping if it finds zero. The threshold is strict: the complete declared grid must have fewer mismatches than the configured threshold (`1`–`4097`). A mismatch includes missing blocks and occupied cells where the schematic expects air; the threshold is a site-selection score, not permission to dig. Effective balanced mode, including a configured balanced default, authorizes only the narrow reviewed vegetation class after full preflight and fresh exact-state checks, without an extra clearing prompt. Terrain, structures, and other unclassified obstructions remain protected, and destructive placement is not enabled.

Balanced planning is bounded to 250,000 world reads and two seconds across its candidate search. Raise is separately bounded to a footprint of 256 columns, schematic height 64, rise/foundation depth 32, 4,096 planned edits, 100,000 inspection reads, two seconds, and 4,096 entities. Raise uses the active dimension codec bounds, checks the complete declared volume, support and direct placement reach, and requires a complete safe plan before its first edit. If a budget is exhausted, no partial plan is selected. All modes retain fresh world validation; settings do not replace it or authorize demolition.

## Materials and continuation

The runtime remembers only one compact latest operation per checkout in ignored `tmp/last_schematic_op.json`: pack, schematic name, exact release and format, selected grid-minimum origin, cardinal orientation, and placement mode. It is local shared memory, not per-bot history; bots using the same checkout can replace the same latest record. Missing, corrupt, unsafe, or unwritable memory disables continuation with a warning but does not disable ordinary new builds. No remembered operation runs automatically on startup, and the record contains no approval, progress, source snapshot, world identity, or ownership proof, so an explicit continuation must reload the exact current release/format and validate the selected world afresh.

Use the explicit `continueSchematic` action to select the latest remembered operation; it takes no guessed coordinates. Continuation policy precedence is an explicit `continuationPolicy` option, then `schematic_continuation_policy`, then `ask`. `ask` performs read-only full-grid analysis and requests one transient yes/no decision; a yes is followed by fresh validation before placement. `allow` still requires an explicit continue request and the same complete validation. `deny` refuses remembered continuation, and `off` disables remembered continuation only—it does not weaken ordinary build obstruction safety. Continuation never searches for another site, clears or digs, or resumes automatically. It retains exact matching cells, locates the first missing cell in bottom-up x-fastest order, and places missing cells only after every declared cell and required support is verifiable. Raise continuation is refused unless its foundation can be fully verified; the compact journal stores no foundation plan, so ambiguous partial foundations are not reconstructed.

The journal cannot prove that the current world is the same world as the original operation, that the reloaded source bytes are unchanged, or that matching blocks belong to the bot or requesting player. Exact state equality is not ownership evidence. Source content is interpreted from the currently reloaded exact release and format, and continuation uses only the currently selected connection and dimension; any observable lifecycle change cancels the attempt. Ask decline, cancellation, replacement, or changed site performs no continuation writes, and stale callbacks cannot remove a newer journal entry.
