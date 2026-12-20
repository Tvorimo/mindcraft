# Player Guide

This is the canonical player-facing guide for Mindcraft. Schematic builds use locally supplied compiled files; this guide is an initial foundation, with command, orientation, preview, and continuation details to be expanded alongside their implementation slices.

The placement settings and mode behaviors described below are the planned interface. The resolver is not yet connected to build commands, and the new modes are not yet implemented; existing commands retain their current behavior until the later implementation slices are completed.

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

Balanced mode is a one-operation intent to clear only reviewed vegetation after complete preflight and fresh exact-state checks; it does not authorize terrain or structure demolition, and type allowlisting cannot prove vegetation is natural. Delicate mode is the default fixed-site, zero-clearing choice. Destructive placement and multi-elevation terrain grading are deferred; invalid configuration is rejected rather than silently ignored.

## Player commands

Use the schematic listing and build commands available in-game to select compiled content. Later guide updates will document the complete registered command set and concise request syntax.

## Placement choices and safety

Delicate, balanced, and raise mode behavior, cardinal orientation, anchor/Offset placement, and site-selection limits are documented here as their player-facing slices are implemented. All modes retain safety checks; settings do not replace fresh world validation or authorize demolition.

## Materials and continuation

The runtime remembers only one compact latest operation per checkout in ignored `tmp/last_schematic_op.json`: pack, schematic name, exact release and format, selected grid-minimum origin, cardinal orientation, and placement mode. It is local shared memory, not per-bot history; bots using the same checkout can replace the same latest record. Missing, corrupt, unsafe, or unwritable memory disables continuation with a warning but does not disable ordinary new builds. No remembered operation runs automatically on startup, and the record contains no approval, progress, source snapshot, world identity, or ownership proof, so an explicit continuation must reload current content and validate the selected world afresh.
