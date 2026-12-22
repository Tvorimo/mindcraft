# Mindcraft Player Guide

This is the canonical player-facing guide. Ask your bot naturally for ordinary actions. The command names below are the commands registered by this runtime; operator-only controls remain subject to the server's operator policy. Schematic chat has a deliberately small, punctuation-light grammar documented below. For runtime architecture, integration, and developer checks, see the [developer guide](README.md).

## In this guide

- [Direct schematic chat examples](#punctuation-free-schematic-chat-examples)
- [Discover schematics and check material needs](#discover-schematics-and-preview-survival-materials)
- [Choose a placement mode](#choose-a-placement-mode)
- [Coordinates and orientation](#coordinates-and-orientation)
- [Remember, continue, or cancel work](#remembering-continuing-and-cancelling)
- [Follow an end-to-end player workflow](#end-to-end-player-workflow)

## Registered commands

These names are registered in the current runtime. The bot can explain command-specific arguments when you ask it; schematic commands and their exact options are documented in detail in this guide.

### Information and lookup

| Command | Purpose |
| --- | --- |
| `!listSchematics` | List exact compiled pack/name/release/format entries available locally, with validated declared dimensions. |
| `!stats` | Report the bot's location, health, hunger, and time of day. |
| `!inventory` | Show the bot's inventory. |
| `!nearbyBlocks` | Report nearby blocks. |
| `!blockAt` | Inspect a block at coordinates, including state such as facing or half. |
| `!locate` | Locate a player, nearest entity/block type, or entity by id without travelling there. |
| `!describeBlocks` | List nearest blocks of a requested type. |
| `!scanBlocks` | Inspect blocks in a box between two corners; boxes up to 2,048 blocks also get a top-down layer map. |
| `!craftable` | Show items craftable from the bot's inventory. |
| `!entities` | List nearby players and entities with their ids. |
| `!modes` | Show available automatic modes, documentation, and on/off status. |
| `!getCraftingPlan` | Show a requested item's crafting ingredients and inventory shortfall. |

### Movement, building, and survival

| Command | Purpose |
| --- | --- |
| `!goTo` | Travel to a player, nearest entity/block type, entity id, or position. |
| `!follow` | Follow a player or entity for a duration; interruption ends following. |
| `!moveAway` | Move away from the current location by a distance. |
| `!placeHere` | Place one block at the current location; not for building structures. |
| `!fillBlocks` | Fill a box with one block type, or clear it with air. |
| `!collectBlocks` | Collect nearby blocks of a requested type. |
| `!goToBed` | Travel to a bed and sleep. |
| `!stay` | Stay in place while still defending against danger and picking up nearby drops; this does not rest or heal. |
| `!digDown` | Dig downward a requested distance, stopping for water, lava, or a large drop. |
| `!goToSurface` | Move to the highest block above the bot, usually the surface. |
| `!lookAt` | Look at a target and describe what is visible. |
| `!useOn` | Use a tool or the bot's hand on a target. |

### Items, crafting, and trading

| Command | Purpose |
| --- | --- |
| `!givePlayer` | Give inventory items to a player. |
| `!consume` | Eat or drink an item. |
| `!equip` | Equip an item. |
| `!putInChest` | Put items into the nearest or specified chest. |
| `!takeFromChest` | Take items from the nearest or specified chest. |
| `!viewChest` | View item counts in the nearest or specified chest. |
| `!discard` | Discard items from inventory. |
| `!craftRecipe` | Craft a recipe a requested number of times. |
| `!smeltItem` | Smelt an item in a furnace; the bot may place a furnace it carries if none is nearby. |
| `!clearFurnace` | Take all items out of a furnace. |
| `!showVillagerTrades` | Show a specified villager's trades. |
| `!tradeWithVillager` | Trade with a specified villager. |

### Agent controls and coordination

| Command | Purpose |
| --- | --- |
| `!newAction` | Request a custom behavior not covered by a registered command. Code writing is disabled by default and requires the explicitly insecure `allow_insecure_coding` setting. |
| `!stop` | Stop currently executing actions and commands, including schematic work. |
| `!stfu` | Operator-only: stop chatting and self-prompting without stopping the current action. |
| `!restart` | Operator-only: restart the agent process. |
| `!clearChat` | Operator-only: clear the bot's conversation history. |
| `!attack` | Attack a nearby entity, entity id, or named player until it dies or escapes. |
| `!setMode` | Turn an automatic behavior mode on or off. |
| `!goal` | Set an ongoing goal for continuous self-prompting. |
| `!endGoal` | End self-prompting and the current goal action. |
| `!messageBot` | Send another bot (or all bots) a message for its next prompt; bots do not hear ordinary player chat. |
| `!setTimer` | Set a timer that prompts the bot with a message when it expires; up to three timers can run at once. |

### Schematic commands

| Command | Purpose |
| --- | --- |
| `!previewSchematicMaterials` | Show a non-destructive, active-registry-verified survival material preview for one exact compiled schematic. |
| `!findSchematicSite` | Inspect a schematic without edits and remember up to five safe, spaced site options for this session. |
| `!buildSchematic` | Build one exact compiled schematic at the bot's floored position or an optional explicit coordinate triple. |
| `!continueSchematic` | Explicitly analyze and, when policy allows, continue the latest remembered operation at its saved site. |

## Schematic setup and configuration

The runtime consumes compiled schematic files that you supply locally; it does not compile or download packs. The directory is selected in this order: `SCHEMATICS_DIR` environment variable, `schematics_dir` in [`settings.js`](../settings.js), then the repository-root `schematics/packs` directory. Relative paths are based at the runtime repository, regardless of the launch working directory. Use `!listSchematics` to discover exact names. When both `.schem` (Sponge) and `.schematic` (MCEdit) variants match, select `format`; the runtime does not guess or fall back to another release, pack, or format.

To migrate existing content from the former `tmp/schematics` default, copy the packs into `schematics/packs`, or explicitly keep using the old directory by setting `SCHEMATICS_DIR=tmp/schematics` or `schematics_dir: 'tmp/schematics'`. The runtime does not search the former directory or move files automatically.

The twelve local keys and built-in defaults are:

| [`settings.js`](../settings.js) key | Default | Accepted values |
| --- | --- | --- |
| `schematic_placement_mode` | `delicate` | `delicate`, `clearing`, `raise`, `grading`, `destructive` |
| `schematic_continuation_policy` | `ask` | `ask`, `allow`, `deny`, `off` |
| `schematic_search_radius` | `4` | Integer `0`–`16` |
| `schematic_search_threshold` | `9` | Integer `1`–`4097`, strict full-grid mismatch threshold |
| `schematic_search_strategy` | `stepped` | `all`, `stepped`, `bisect` |
| `schematic_search_step` | `2` | Integer `1`–`16` |
| `schematic_search_policy` | `first_valid` | `first_valid`, `exhaustive` |
| `schematic_search_bisect_depth` | `2` | Integer `0`–`3` |
| `schematic_search_options` | `1` | Integer `1`–`5` |
| `schematic_search_max_tier` | `grading` | `delicate`, `clearing`, `raise`, `grading`, `destructive` |
| `schematic_search_min_spacing` | `6` | Integer `2`–`32` horizontal blocks |
| `schematic_grading_max_cut` | `2` | Nonnegative safe integer blocks; `0` disables cuts |
| `schematic_grading_max_fill` | `2` | Nonnegative safe integer blocks; `0` disables fills |
| `schematic_grading_max_reads` | `4096` | Positive safe integer unique preflight cells |
| `schematic_grading_max_edits` | `128` | Positive safe integer cut/fill edits |

Example local settings fragment (the root settings file contains these examples as comments so they remain inert until copied/uncommented):

```js
{
    schematic_placement_mode: 'clearing',
    schematic_continuation_policy: 'ask',
    schematic_search_radius: 4,
    schematic_search_threshold: 9,
    schematic_search_strategy: 'stepped',
    schematic_search_step: 2,
    schematic_search_policy: 'first_valid',
    schematic_search_bisect_depth: 2,
    schematic_search_options: 1,
    schematic_search_max_tier: 'grading',
    schematic_search_min_spacing: 6,
    schematic_grading_max_cut: 2,
    schematic_grading_max_fill: 2,
    schematic_grading_max_reads: 4096,
    schematic_grading_max_edits: 128,
}
```

For every key, precedence is explicit named command option → local setting → built-in default. An omitted or `null` command option inherits; zero radius and zero grading cut/fill are valid. Invalid configured values are reported before world mutation, even if that field is overridden for one request. The build options are `mode`, `orientation`, `format`, `clearSite`, `x`, `y`, `z`, `continuationPolicy`, `radius`, `threshold`, `strategy`, `step`, `selection`, `bisectDepth`, `gradingMaxCut`, `gradingMaxFill`, `gradingMaxReads`, and `gradingMaxEdits`. `previewSchematicMaterials` accepts `pack`, `name`, and optional `format`; `continueSchematic` accepts only optional `continuationPolicy` and takes no selection or coordinates.

## Punctuation-free schematic chat examples

Replace `Andy` with the bot's actual name, and replace the example pack and schematic with names shown by `!listSchematics`.

The repeated `example-pack/example-schematic` selection is a reusable placeholder for parser and option examples, not a claim that this pack is installed or that repeated examples refer to distinct assets. Substitute exact entries from the local catalog.

- Addressed build: `Andy, build example-pack/example-schematic clearing facing east`
- Concise bang build: `!buildSchematic example-pack example-schematic clearing east`
- Advanced clearing options: `!buildSchematic example-pack example-schematic clearing radius=3 threshold=8 strategy=all step=2 selection=exhaustive bisectDepth=1`
- Addressed grading: `Andy, build example-pack/example-schematic grade the slope`
- Advanced grading options: `!buildSchematic example-pack example-schematic grading gradingMaxCut=2 gradingMaxFill=2 gradingMaxReads=4096 gradingMaxEdits=128`
- Concise destructive rebuild: `!buildSchematic example-pack example-schematic destructive`
- Addressed continuation: `Andy, continue the last schematic`
- Concise continuation: `!continueSchematic`
- Addressed oriented build at a finite target: `Andy, build example-pack/example-schematic delicate facing north x=10 y=64 z=-4`
- Addressed oriented build at a finite target: `Andy, build example-pack/example-schematic delicate facing south x=-10.5 y=64.75 z=-4.25`
- Addressed oriented build at a finite target: `Andy, build example-pack/example-schematic delicate facing east x=10 y=-64.5 z=-4`
- Addressed oriented build at a finite target: `Andy, build example-pack/example-schematic raise facing west x=-10 y=64 z=4.5`

These chat forms need no quotes, parentheses, or coordinate placeholders. The simple build targets the bot's floored position. If you need an explicit target, use all three finite named assignments, such as `x=10 y=64 z=-4`; partial coordinates are rejected. Horizontal-search assignments compose independently with any preparation policy; `threshold` applies only to clearing, and grading budgets require `grading` mode. Malformed recognized requests are refused rather than sent to the model or partially interpreted as another command. A request addressed to another known bot is not executed locally. Ordinary actions and unrelated legacy commands remain available.

The model interface remains a named-parameter JSON command, for example:

```command
{"name":"buildSchematic","params":{"pack":"example-pack","name":"example-schematic","mode":"clearing","orientation":"east"}}
```

## Find and choose a schematic site

`!findSchematicSite` is read-only: it inspects the world, reports indexed origins and preparation summaries, and remembers at most five choices in session working memory. It does not clear, grade, raise, demolish, place blocks, or write a build-recovery journal. The examples use a placeholder selector; replace it with a validated catalog entry.

### The six discovery tiers

The finder checks these tiers in order, stopping at the configured maximum tier:

1. **Delicate at the requested origin:** exact matching cells and air-only placement; no preparation.
2. **Clearing at the origin:** only the reviewed natural-vegetation allowlist may be cleared.
3. **Clearing with horizontal search:** evaluates same-height offsets inside the configured radius; no slope-following.
4. **Raise with vertical search:** checks bounded upward origins and a conservative foundation; never digs.
5. **Grading:** bounded cut/fill at the origin, with horizontal candidates only when search is enabled; it is limited to verified natural terrain and grading budgets.
6. **Destructive:** full-footprint demolition/rebuild evaluation, only when destructive is the requested/configured maximum; every candidate remains advisory.

`maxTier=delicate` stops after tier 1. `maxTier=clearing` includes tiers 2–3; `raise` includes tier 4 and all lighter tiers; `grading` includes tier 5 and lighter tiers (the default); `destructive` includes all six. The preparation policies are delicate, clearing, raise, grading, and destructive; horizontal search is a modifier, not a sixth policy. Finder tiers are distinct from direct builds: the finder evaluates its clearing-search tier when that tier is within `maxTier`, while a direct build searches horizontally only when explicitly requested. Horizontal search is an opt-in modifier for direct builds and composes with all five preparation policies. Use natural `nearby` or registered-action `search=true`; neither changes the selected policy or its edit permissions. For a direct build, these paired natural, bang, and model forms select each policy:

| Policy | Natural English | Bang command | Model action |
| --- | --- | --- | --- |
| Delicate | `Andy, build pack1/04_pagoda without clearing` | `!buildSchematic pack1 04_pagoda delicate` | `{"name":"buildSchematic","params":{"pack":"pack1","name":"04_pagoda","mode":"delicate"}}` |
| Clearing | `Andy, build pack1/04_pagoda clear grass` | `!buildSchematic pack1 04_pagoda clearing` | `{"name":"buildSchematic","params":{"pack":"pack1","name":"04_pagoda","mode":"clearing"}}` |
| Raise | `Andy, build pack1/04_pagoda raise` | `!buildSchematic pack1 04_pagoda raise` | `{"name":"buildSchematic","params":{"pack":"pack1","name":"04_pagoda","mode":"raise"}}` |
| Grading | `Andy, build pack1/04_pagoda grade the slope` | `!buildSchematic pack1 04_pagoda grading` | `{"name":"buildSchematic","params":{"pack":"pack1","name":"04_pagoda","mode":"grading"}}` |
| Destructive | `Andy, build pack1/04_pagoda demolish and rebuild` | `!buildSchematic pack1 04_pagoda destructive` | `{"name":"buildSchematic","params":{"pack":"pack1","name":"04_pagoda","mode":"destructive"}}` |

The natural policy phrases express a direct build mode. For discovery, use a maximum tier instead; for example, `Andy, find a spot for pack1/04_pagoda grade the slope`, `!findSchematicSite pack1 04_pagoda maxTier=grading`, or `{"name":"findSchematicSite","params":{"pack":"pack1","name":"04_pagoda","maxTier":"grading"}}`. The six tiers are finder stages, not six placement policies.

### Requesting one to five alternatives

`options` is an integer from 1 to 5. One option stops at the first complete safe result in the lowest successful tier, even if selection policy is exhaustive. Requests for 2–5 keep scanning later tiers and collect distinct origins until the requested count, maximum tier, shared read budget, or deadline is reached. Alternatives must be at least `minSpacing` horizontal blocks apart; vertical copies of one footprint do not count as separate choices. Search results are ordered deterministically by tier and candidate order, and each result includes its one-based index, coordinates, recommended policy, and preparation summary.

| Count | Natural English | Bang command | Model action |
| --- | --- | --- | --- |
| 1 | `Andy, find a spot for pack1/04_pagoda` | `!findSchematicSite pack1 04_pagoda options=1` | `{"name":"findSchematicSite","params":{"pack":"pack1","name":"04_pagoda","options":1}}` |
| 2 | `Andy, find 2 spots for pack1/04_pagoda` | `!findSchematicSite pack1 04_pagoda options=2` | `{"name":"findSchematicSite","params":{"pack":"pack1","name":"04_pagoda","options":2}}` |
| 3 | `Andy, find 3 spots for pack1/04_pagoda` | `!findSchematicSite pack1 04_pagoda options=3` | `{"name":"findSchematicSite","params":{"pack":"pack1","name":"04_pagoda","options":3}}` |
| 4 | `Andy, find 4 spots for pack1/04_pagoda` | `!findSchematicSite pack1 04_pagoda options=4` | `{"name":"findSchematicSite","params":{"pack":"pack1","name":"04_pagoda","options":4}}` |
| 5 | `Andy, find 5 spots for pack1/04_pagoda` | `!findSchematicSite pack1 04_pagoda options=5` | `{"name":"findSchematicSite","params":{"pack":"pack1","name":"04_pagoda","options":5}}` |

No safe site and fewer-than-requested alternatives are reported distinctly. Search is bounded by one shared 250,000-read/two-second ceiling; grading's configured read limit may tighten the work. A budget/deadline stop may return only fully checked candidates with a truncation reason. Incomplete inspection, cancellation, or changed world/session identity cannot publish a selectable result. For bounded horizontal grading search, natural `find a flat spot` enables the search modifier; the model action can set `search: true`. Radius, strategy, step, and bisection bounds can further limit candidate sampling.

### Numeric prefixes, directions, and coordinates

Natural prefix selectors preserve filename digits: `Andy, find a spot for 04 of pack1` and `Andy, find a spot for #02 from pack1`. Model actions use `{"name":"findSchematicSite","params":{"pack":"pack1","prefix":"02","options":3}}`; a bang finder command uses an exact pack and schematic name. Prefix matching is confined to that pack and the literal filename prefix (`02` does not become `2` or match `020`); multiple matching files, releases, or formats are refused instead of guessed. For a direct build, `Andy, build schematic #02 from pack1`, `!buildSchematic pack1 02_pagoda`, and `{"name":"buildSchematic","params":{"pack":"pack1","prefix":"02"}}` illustrate natural, bang, and model selection surfaces.

Cardinal direction controls authored orientation, not the bot's facing: `Andy, find a spot for pack1/04_pagoda facing east`, `!findSchematicSite pack1 04_pagoda east`, and `{"name":"findSchematicSite","params":{"pack":"pack1","name":"04_pagoda","orientation":"east"}}` are equivalent orientation requests. Coordinates are optional but must be supplied as a complete finite triple. Natural forms include `at 120 64 -30` and `at x=120 y=64 z=-30`; bang/model forms use `x=120 y=64 z=-30` or named JSON values. For example: `!findSchematicSite pack1 04_pagoda east x=120 y=64 z=-30` and `{"name":"findSchematicSite","params":{"pack":"pack1","name":"04_pagoda","orientation":"east","x":120,"y":64,"z":-30}}`. Values are floored once, including negative fractions.

### Select a remembered option safely

Choose an indexed result without repeating its coordinates: `Andy, build option 2`, `!buildSchematic option=2`, or `{"name":"buildSchematic","params":{"option":2}}`. `use spot 2` and `go with #2` are natural selection variants. Options live only in the current session and are tied to the exact schematic source, orientation, world, and candidate snapshot. A replacement discovery invalidates the previous list before it scans; `!stop`, another build, interruption/cancellation, lost session, changed world/source/orientation, or stale site state also invalidates it. If the site changed, selection is rejected and you must discover again; it never silently relocates or escalates the selected build. Selection freshly revalidates the chosen site before any edits.

Discovery of destructive candidates—including `including demolition`, `maxTier=destructive`, or selecting a destructive option—is never demolition approval. A selected destructive result requires the separate explicit demolition-confirmation lifecycle and a fresh full-footprint hazard check. No finder or remembered option can approve destruction. Continuation is separate: it consults the durable operation journal, not site-option memory; use `Andy, continue building`, `!continueSchematic`, or `{"name":"continueSchematic","params":{}}` for an explicit continuation request.

## Discover schematics and preview survival materials

Use the registered query to inspect the local catalog before choosing a schematic. It takes no arguments and reports exact pack/name entries, releases, available formats, and declared dimensions. Use those exact catalog values in later action calls; the example names below are placeholders, not a promise that a particular pack is installed.

The registered action interfaces are distinct from the small direct-chat grammar above. The catalog query takes no parameters; a material preview requires exact `pack` and `name`, and accepts optional `format` (`sponge` or `mcedit`) when matching variants are ambiguous:

```command
{"name":"listSchematics","params":{}}
{"name":"previewSchematicMaterials","params":{"pack":"example-pack","name":"example-schematic","format":"sponge"}}
```

Illustrative addressed LLM-mediated equivalents (not parser-recognized schematic chat syntax):

> Player: Andy, list the available schematics.
>
> Player: Andy, preview survival materials for example-pack/example-schematic using sponge format.

The preview is a non-destructive requirements estimate based on the selected schematic and active registry. It may report unresolved states and does not guarantee obtainability or placement. Its inventory figures are only as current as the inventory snapshot used for that preview; they do not establish that the bot has enough materials, and they do not inspect accessible chests. Ask separately for an actual inventory and accessible-chest check, and proceed only from observed counts; do not treat a requirements preview as proof of sufficiency.

`format` selects a catalog variant for the preview; it is not a build orientation. Orientation is supported on the build action and on the direct build grammar, such as the addressed north-facing build above. The preview action does not accept orientation, and direct chat does not accept `format`; use the registered build action when an explicit format is needed for construction.

## Modes, orientation, and safety

- **Delicate** is the default fixed-origin mode. It preserves the requested site, retains exact matching states, and places missing non-air cells only into air. It refuses occupied mismatches, occupied cells where the schematic expects air, unsafe/unknown states, and incomplete inspection. At the requested origin it never digs, clears, lays a foundation, or scaffolds; opt-in horizontal search may evaluate other origins without changing those permissions. `clearSite` cannot make it destructive.
- **Raise** searches upward from the requested Y for the lowest safe site, at most 32 blocks higher; without horizontal search it keeps X/Z fixed, while the opt-in modifier also checks bounded horizontal origins. It may place a conservative dirt foundation only into verified air over stable ground, then places the full schematic in deterministic order. It never digs, grades terrain, clears a path, or uses arbitrary scaffolding. Unsafe, unknown, unreachable, unsupported, over-budget, or uninspectable sites fail before edits; automatic raise recovery and reconstruction of an uncertain partial foundation are disabled.
- **Clearing** evaluates the requested origin by default. Add the opt-in horizontal-search modifier (`nearby` in natural chat or `search=true` on the registered action) to check candidates within a circle at the requested fixed Y; it does not follow slopes. This modifier is independent of preparation policy and also composes with delicate, raise, grading, and destructive. `all` checks every integer offset, `stepped` samples step-multiple offsets, and `bisect` samples disk-intersecting rectangles breadth-first. The last two can miss a safe site between samples. `all` and `stepped` candidates sort by squared distance, then X, then Z; `bisect` uses that order within each breadth-first level, not across levels. `first_valid` selects the first fully inspected safe candidate; `exhaustive` chooses the fewest full-grid mismatches, with generation order breaking ties and early stop at zero. A candidate must have strictly fewer full-grid mismatches than `threshold`; intended-air obstructions count. Threshold is a site-selection score, never permission to dig.

An effective clearing mode (including a clearing local default) permits only the reviewed ordinary vegetation allowlist for that operation after complete preflight and fresh exact-state checks; it does not need a second clearing prompt. The legacy `clearSite` option is not a general approval: delicate and raise still do not clear, and it cannot authorize terrain or structure removal. The allowlist identifies block types and cannot prove that vegetation was naturally generated or not player-placed. Dirt, grass blocks, stone, snow, sand, gravel, and structures remain protected in delicate, raise, and clearing modes; unknown or unclassified obstructions remain protected in every mode.

- **Grading** keeps the selected X/Z footprint and elevation fixed at each candidate origin. It plans a level foundation only within the configured cut, fill, unique-read, and cut/fill-edit budgets; without the separate horizontal-search modifier it evaluates only the requested origin, and with it the bounded candidate search can evaluate nearby origins. It never changes elevation or excavates beyond the grading plan. Default cut/fill depths are two blocks, with 4096 preflight reads and 128 grading edits. It accepts only conservatively verified natural terrain with continuous safe support and rejects ambiguous/player-built terrain, cavities, fluids, unsafe gravity effects, missing stable fill, unavailable tools, protected blocks, or any budget overflow before the first edit. Use the four `gradingMax...` options or their `schematic_grading_max_...` settings to tune the limits.
- **Destructive** clears and reconstructs the complete schematic volume, including authored air and already matching blocks; it never authorizes edits outside that footprint. Selecting `destructive` for one build or configuring `schematic_placement_mode: 'destructive'` supplies explicit destructive intent for that operation only; the non-default selection itself does not trigger a second yes/no prompt. A separate consent callback applies only if a build path invokes it without prior destructive intent. `clearSite` and clearing vegetation authorization never authorize demolition. Destructive preflight rejects hazards and unavailable harvesting tools before mutation.

Both new modes fail closed on unknown/unloaded or unclassified blocks, containers/block entities, fluids, portals, unbreakable states, unsafe support, or any site that cannot be checked completely. A rejection names the reason and relevant bound; choose a safe site, correct the configuration, supply the required resources, or reduce the requested operation rather than switching modes to bypass a safety check. Before each edit the runtime rechecks the target/support and verifies the resulting world state. If a world change, interruption, or failed postcondition happens mid-operation, it stops and reports verified and uncertain work; it does not automatically roll back. A repeated request performs fresh preflight, and destructive work needs fresh explicit intent/approval as applicable.

North is the authored identity and default orientation, not a request to align the schematic with the bot's current facing; east, south, and west are successive clockwise cardinal turns, independent of the bot's facing. The default target is the bot's floored position; optional `x`, `y`, and `z` must be supplied together and are floored once. The transform preserves the full declared grid, including air margins. A schematic's optional authored `MindcraftAnchor` and Sponge `Offset` are composed once; with an anchor, the transformed anchor pivot targets the requested point, so the selected transformed grid minimum may differ from that pivot. Without an authored anchor, the transformed grid minimum targets that point. The bot reports the selected grid minimum, orientation, and mode.

`!previewSchematicMaterials` inspects inventory and the active registry without changing the world, inventory, or source. A survival build also prints the preview before placement. Variant, multipart, or unverified item mappings stay unresolved; listed counts do not guarantee that items are obtainable or that the server can place the build.

## Choose a placement mode

Use the terrain and the amount of change you actually want to authorize to choose a mode. These direct requests use the parser-supported forms above; substitute an exact pack/name from your catalog:

- **Delicate — a flat, empty plot for a small garden.** It keeps the requested site and will only fill air; an occupied mismatch is a refusal, not a reason to clear the plot. Direct request: `Andy, build example-pack/example-schematic delicate`
- **Raise — a low spot where the same footprint is safe slightly higher.** It keeps X/Z fixed and checks upward for the lowest safe placement, no more than 32 blocks above the requested Y; it does not dig or clear a path. Direct request: `Andy, build example-pack/example-schematic raise`
- **Clearing — a level site, with optional nearby horizontal alternatives.** The direct build checks the requested origin by default; add `nearby` (or registered-action `search=true`) to search within its configured radius at the requested elevation. It does not follow a slope. Direct request: `Andy, build example-pack/example-schematic clearing nearby`
- **Grading — a mildly uneven, verified natural slope.** It keeps elevation fixed and cuts/fills only within its configured depth, read, and edit budgets; without opt-in horizontal search it checks only the requested origin, while `nearby` (or registered-action `search=true`) also searches bounded horizontal origins; ambiguous or player-built ground is rejected. Direct request: `Andy, build example-pack/example-schematic grading`
- **Destructive — a deliberate rebuild of a bounded structure footprint.** It clears and reconstructs occupied cells and authored air only inside that schematic volume. Explicitly selecting the non-default `destructive` mode supplies per-build intent; that selection itself does not trigger a second yes/no prompt. Direct request: `Andy, build example-pack/example-schematic destructive`

For a one-request direct-build horizontal search, add `nearby` to a supported natural request or set `search=true` on a registered action; this opt-in modifier composes with delicate, clearing, raise, grading, or destructive and does not grant extra edit permissions. Without it, direct builds stay at the requested origin (raise retains its bounded upward policy search). Named options override local settings, which override built-in defaults; the built-in mode is `delicate`. Horizontal-search controls are `radius` 0–16, `step` 1–16, `strategy` `all`, `stepped`, or `bisect`, `selection` `first_valid` or `exhaustive`, and `bisectDepth` 0–3. `threshold` 1–4097 is specific to clearing (a strict mismatch limit, not permission to dig). `gradingMaxCut` and `gradingMaxFill` are nonnegative safe integers (zero disables that edit); `gradingMaxReads` and `gradingMaxEdits` are positive safe integers. Defaults and local setting names remain in the configuration table above.

### Clear-site action authorization is not a chat argument

`clearSite` is available only on the registered build action, not on the direct chat forms. For example, this action-only parameter expresses one-build authorization for the reviewed ordinary-vegetation allowlist:

```command
{"name":"buildSchematic","params":{"pack":"example-pack","name":"example-schematic","mode":"clearing","clearSite":true}}
```

This authorization is limited to that build and the reviewed plant types; it does not establish natural provenance or authorize demolition of terrain or structures. Clearing mode's reviewed vegetation allowance likewise does not produce a separate yes/no prompt, and an explicit `clearSite: true` action value is authorization rather than a request to ask again. Destructive placement is separate: selecting the non-default `destructive` mode supplies intent for that build; clearing vegetation handling or `clearSite` never authorizes it. Destructive placement remains bounded to the schematic footprint and retains its preflight, hazard, tool, and edit checks.

If a separate consent callback is actually invoked for a build path without prior authorization, only the player who requested that still-current operation can answer. The yes/no response is one-shot and expires after 30 seconds; decline, expiry, a stale operation, or interruption cancels that operation before the protected clearing or rebuild proceeds. These callback rules do not mean that clearing vegetation allowance, `clearSite: true`, or an explicitly selected non-default `destructive` mode prompts again.

## Coordinates and orientation

### Coordinate targets and authored anchors

For an explicit build target, provide all three finite values as `x`, `y`, and `z`; a partial triple or any non-finite coordinate is rejected. Accepted finite coordinates are floored once before placement, including negative or fractional values. The default target is the bot's floored position.

North is the authored identity and default orientation, not a request to align the schematic with the bot's current facing. East, south, and west rotate the authored grid clockwise from north; choosing a direction is independent of which way the bot faces.

When a schematic has authored `MindcraftAnchor` metadata, the transformed anchor pivot targets the requested point; the transformed grid minimum may therefore be elsewhere. Without authored anchor metadata, the transformed grid minimum targets that point. The grid dimensions do not change, and the guide describes authored metadata only—it does not create or set anchor metadata or provide an anchor-setting command.

## Remembering, continuing, and cancelling

After selecting a site, the runtime can remember the most recent build selection and site for an explicit continuation request. This remembered selection is shared by bots using the same runtime checkout, not kept separately for each player. If it cannot be safely read or saved, continuation is unavailable but new builds can still be requested. Nothing resumes on startup, and matching blocks do not prove who placed them.

### Recover an interrupted build explicitly

If an interrupted build left a valid remembered operation, request continuation explicitly with either parser-supported form:

- Addressed recovery: `Andy, continue the last schematic`
- Argument-free bang action: `!continueSchematic`

Both reuse the saved schematic selection and selected site; they do not take coordinates or search for another site. The addressed wording is exact, and `!continueSchematic` takes no arguments. Continuation does not happen automatically.

The default `ask` policy analyzes the remembered operation and asks for a one-time confirmation before fresh validation and placement. A per-call policy override belongs to the registered action interface, not either direct chat form; for example, this registered action call selects `allow` for this explicit request:

```command
{"name":"continueSchematic","params":{"continuationPolicy":"allow"}}
```

`allow` skips the confirmation only; it still requires an explicit continuation request and full fresh safety validation. `deny` refuses remembered continuation, while `off` disables it. The registered `continueSchematic` action accepts `ask`, `allow`, `deny`, or `off` as its optional `continuationPolicy`; do not append these values to `!continueSchematic` or the addressed phrase.

Illustrative LLM dialogue only (not a parser-covered phrase or a guaranteed command): a player might say “Andy, continue building.”

### Cancel current work instead of recovering it

Use `!stop` separately when you intend to cancel: it stops currently executing commands/actions and invalidates pending schematic recovery. This is cancellation, not a pause-and-resume sequence; do not expect a later continuation request to restore work canceled by `!stop`.

Continue explicitly with the addressed or bang example above. The remembered selection and site are checked without coordinates or another site search. `continuationPolicy` precedence is explicit option → local `schematic_continuation_policy` → `ask`:

- `ask` performs read-only full-grid analysis, asks once for a transient yes/no, and freshly validates after yes.
- `allow` still requires your explicit continue request and full fresh validation.
- `deny` refuses remembered continuation.
- `off` disables remembered continuation only; it does not weaken ordinary build safety.

Continuation uses the exact remembered release and format, verifies the whole declared volume and support, then starts at the first missing cell. Occupied mismatches, intended-air obstructions, unknown/unloaded cells, or unverified support reject the request before writes. It never searches, clears, digs, or resumes automatically. Raise continuation is refused if its foundation cannot be fully verified; a changed connection, dimension, or world cancels the attempt.

Use `!stop` to stop current commands/actions; an explicit stop or replacement invalidates pending schematic recovery. Death, disconnect, respawn, changed world, declined/expired confirmation, or cancellation also prevents continuation writes. An eligible temporary interruption may allow repeating the same `!buildSchematic` selection to resume its in-process operation after cleanup and fresh validation; this is separate from the latest-operation continuation journal. There is no detached retry loop or automatic revival of cancelled work.

Offline schematic and ownership tests exercise request normalization, configured limits, preflight policy, and mocked edit/recovery behavior. They do not certify live Minecraft physics, server plugins, or every registry's natural-terrain evidence; grading remains deliberately conservative where the runtime cannot establish safe support or provenance.

## End-to-end player workflow

The dialogue below is illustrative, model-mediated interaction—not a parser contract or a promise about local assets or live world state. Each reply is a conditional example: it is appropriate only if the catalog, fresh inventory/chest checks, and site inspection actually return the observations described. If an observation is unavailable, stale, or different, report that and re-check; do not infer it from the material preview.

> **Player:** Andy, list the available schematics and show a material preview for the exact entry I choose.
>
> **Andy (illustrative, model-mediated):** If the catalog actually lists `example-pack/example-schematic` with a Sponge variant, that exact entry can be selected for preview; the example name is a placeholder, so use the pack, name, and format your catalog reports. If that selected preview reports a requirement of 32 oak planks, that is a requirement estimate, not evidence that I have them.
>
> **Player:** Check your current inventory and accessible chests for those materials. Tell me the observed counts separately; don't count the preview as stock.
>
> **Andy (illustrative, model-mediated):** In this sample only, after fresh checks succeed, suppose I observe 24 oak planks in inventory and 12 in an accessible chest. That is 36 observed planks against the preview's 32-plank estimate. If a chest cannot be reached, counts differ, or any required material is short, I would report that observed shortfall instead; I would not assume the preview supplied anything.
>
> **Player:** The build site is uneven. I want to keep this footprint and allow only modest changes. Which mode is safer?
>
> **Andy (illustrative, model-mediated):** If inspection confirms a mild, verified natural slope, grading keeps the footprint and elevation fixed within its configured cut, fill, read, and edit limits. It refuses ambiguous or player-built ground and other unsafe or over-budget sites before edits. Clearing is an alternative only if a nearby horizontal site at the requested elevation is acceptable; add the `nearby` search modifier to a direct clearing build, which searches around that elevation and does not follow the slope.
>
> **Player:** Keep the footprint and request bounded grading at x=120, y=64, z=-30, facing east. Do not switch to demolition if the site is unsafe.
>
> **Andy (illustrative, model-mediated):** The supported addressed build request is `Andy, build example-pack/example-schematic grading facing east x=120 y=64 z=-30`; replace the example selection with the exact catalog entry. I would proceed only after the normal fresh site and material checks pass. This request is not destructive intent or blanket clearing permission; if an operation-specific consent callback is actually presented, only your response to that current operation applies, and a decline, expiry, stale response, or interruption does not authorize it to proceed.

The sample counts and catalog entry above are illustrative observations, not defaults. Keep approval tied to the operation that asks for it, and use the recovery and safety limits described in the relevant sections of this guide.
