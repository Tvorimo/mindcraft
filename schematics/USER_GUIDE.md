# Schematic user guide

This is a deterministic typed interface, not freeform interpretation of a description. Use the bot's actual name in place of Andy. List available choices with `Andy !listSchematics` in chat; a listed file may still fail safety or placement checks. See the [technical guide](README.md) for the complete security and placement policies and the [root user guide](../USER_GUIDE.md) for setup.

## Requirements and safety

Schematic listing, selection and building require Node.js 22 and Linux with a
mounted, accessible procfs at `/proc/self/fd` in the process's own environment,
including containers. Windows and macOS hosts are not supported for these
schematic paths; a Linux environment must independently meet the requirement.
If secure reads are unavailable, selection fails closed rather than bypassing
provenance. Conversion, compilation, validation and history-based audits share
this requirement; see the [tooling guide](tooling/BLUEPRINT_TOOLING.md).

Restrict who can interact with the bot using the available server and chat settings. Name-based restrictions are not authentication, especially on offline servers; do not expose a bot with privileged commands to untrusted players. Grant only server-specific Creative and restoration permissions. Earlier confirmed edits are not rolled back on failure. Unsupported, unknown, unsafe or unloaded blocks and incompatible versions fail closed. The build is not a physics sandbox.

Only compatible version-suffixed Sponge schematic variants are selectable. A family chooses the highest eligible version; an explicit versioned filename pins it. Strict validation can reject historical assets; nonvalidated assets require explicit operator consent. A successful selection is not proof of live placement or visual fidelity.

Historical assets remain historical even when accompanied by integrity sidecars: their original authorship and compilation are unknown, and matching hashes are not signatures or certification. The normal policy permits pinned historical assets with warnings; strict-only mode rejects them, even if nonvalidated builds are allowed. A missing half of a sidecar pair, malformed metadata or a mismatched file fails closed. Keep both sidecars: they are runtime integrity policy, not disposable logs. See the [validation policy](tooling/validation/README.md#historical-inventory-sidecars) for the legacy missing-pair exception and precise checks.

## Addressed typed grammar

Start with the exact bot name (case-insensitive, optional `@`, comma or colon), optionally `can you`, `could you` or `would you`, optionally `please`, then `build`. Supply exactly one terminal selector from the table. Pack names are `pack` followed by a positive integer; group and file ID are positive safe integers, optionally zero-padded. File IDs are stable index mappings, not sorted positions.

| Form | Example |
| --- | --- |
| Numeric full or short label | `Andy build file id 01 from group 02 of pack1` |
| Numeric offset or bare | `Andy build offset 1 from 2 group of pack1` |
| Numeric alias prefix | `Andy build schematic file id 1 from group 2 of pack1` |
| Filename by pack | `Andy build file name 02_bee_hot_air_balloon of pack1` |
| Filename slash form | `Andy build file pack1/02_bee_hot_air_balloon` |
| Filename alias | `Andy build schema pack1/02_bee_hot_air_balloon` |
| Description and connector | `Andy please build a balloon using schematic id 1 from group 2 of pack1` |

Numeric labels are `file id`, `id`, `file offset`, `offset`, or the bare number. Either `group 2` or `2 group` is accepted after `from`; labeled IDs and group numbers can use `#`. Any of `schematic`, `schema`, `schem`, and `scheme` can prefix a selector. Filename labels are `file name`, `name`, or `file`; an alias can also introduce the fully pack-qualified filename directly. Names use ASCII letters, digits, underscore, dot or hyphen; case must match the file. Digits-only filenames need an extension. Use an explicit filename label, slash form or extension for names such as `id` and `name`.

Descriptions before the selector do not check or change what the selected file contains, but recognizable replacement and continuation instructions are not silently treated as descriptions. For example, `build the unfinished building using id 1 from group 2 of pack2` is refused because explicit continuation is unavailable in this change; `a model of the unfinished building`, a quoted description, or a selector filename remains inert for continuation detection. The precise bounded grammar is in [technical guide](README.md). `using` or `via` may connect the description to the selector. Reserved selector words in descriptions must be inside balanced double quotes; only escaped double quotes and backslashes are supported. The numeric selector alone may have the exact suffix `instead of this unfinished building`, which is inert and does not remove, replace or locate the building. Other replacement/demolition requests are refused. Ordinary conversation without recognized selector intent may go to the model; recognized malformed, ambiguous, duplicate, injected or incomplete selectors fail closed. No arbitrary paraphrase is guaranteed.

## Placement and orientation

After the selector, use at most one `using` or `via` clause for `delicate`, `raise` or `balanced` mode. Delicate is the default fixed-origin mode and does not clear terrain. Raise searches upward and may add a dirt foundation. Balanced can search horizontally and clear only reviewed vegetation. Destructive mode is unavailable in this change. All modes have conservative positive target and world safety checks.

Balanced mode alone permits space-separated assignments in any order: `radius=0..16`, `threshold=1..4097`, `strategy=all|stepped|bisect`, `step=1..16`, `policy=first_valid|exhaustive`, `bisect_depth=0..3`. The default values are respectively 4, 9, stepped, 2, first_valid and 2. Enum values must be lowercase. For example:

`Andy build id 1 from group 2 of pack1 using balanced mode radius=6 threshold=12 strategy=bisect step=2 policy=exhaustive bisect_depth=3`

An orientation clause can appear before or after the mode clause: `facing east`, `oriented south`, `rotate west`, `rotated to face north`, or `then rotate it towards face east`. Direction can be north/east/south/west or n/e/s/w, case-insensitively. North is the authored orientation; the other directions are successive clockwise quarter turns. Only one orientation and one mode clause are allowed. Rotated stateful targets are mostly unsupported; see the [technical guide](README.md#orientation). Coordinates refer to the transformed volume minimum, including air. Raise and balanced may relocate from the requested anchor.

At the start of an actual build the bot first persists the selected volume origin and orientation in a separate durable start-notice file, then writes the notice to the process console and, when enabled and available, attempts game chat. The origin is the minimum X, Y and Z corner of the entire rotated volume, including air: it is not the bot's position, an input file offset, or the bottom of a raise foundation. Raise can select a higher Y and balanced can select a different horizontal site. Write down the reported origin and orientation if you may need to continue later. Chat mute, disabled chat and private-recipient settings are respected; suppression or an attempted chat is reported without claiming delivery. An unavailable required chat transport or a synchronous console or durable-file error stops the attempt before gameplay changes; a failed file sync can leave a partial file. Console output can still be lost downstream without a synchronous error. A start notice is not proof of completion.

## Direct commands and continuation

Direct command arguments are positional: selector, x, y, z, mode, radius, threshold, orientation, strategy, step, policy, bisect depth. The valid arities are one or four through twelve; two and three are rejected because coordinates form a group. Omit trailing optional arguments or use `null` to inherit defaults. Supply all three finite coordinates or all three `null`; fractional direct coordinates are floored. Examples:

`Andy !buildSchematic("pack1:2:1")`

`Andy !buildSchematic("pack1:2:1", 100, 64, -20)`

`Andy !buildSchematic("pack1:2:1", null, null, null, "balanced", 6, 12, "east")`

Human addressed builds do not accept coordinates. Explicit continuation and destructive placement are unavailable in this change, including when continuation policy is set to allow. The default policy detects and refuses implicit continuation; eligible combat recovery is separate and limited to its verified managed session. Cancellation, replacement, world changes and uncertain edits prevent recovery.

Use `Andy !stop` in chat to cancel; do not assume a request succeeded until the bot reports verification and the result is checked in-world. For screenshot reconstruction by an image-capable coding agent, use the [separate workflow](screenshots/README.md); the in-game bot does not automatically interpret screenshots.
