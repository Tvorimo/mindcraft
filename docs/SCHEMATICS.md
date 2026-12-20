# Runtime schematics

The runtime consumes precompiled schematics from a local directory. It does not
compile content or bundle a schematic pack.

## Directory configuration

The directory is selected in this order:

1. The `SCHEMATICS_DIR` environment variable.
2. The `schematics_dir` value in [`settings.js`](../settings.js).
3. The repository-local `tmp/schematics` directory.

An empty environment/config value is treated as unset. Relative paths are
resolved from the runtime repository root; absolute paths are used as given.
The existing [`tmp/` ignore rule](../.gitignore) excludes the default directory
from version control. Missing content is optional and does not cause a compiler
or bundled assets to be installed.

## Catalogue and safe selection

The runtime catalogue scans versioned files in this shared layout:

```text
SCHEMATICS_DIR/<pack>/<schematic>/<exact-java-release>.schem
SCHEMATICS_DIR/<pack>/<schematic>/<exact-java-release>.schematic
```

The release is an exact numeric Java release, not `latest`, a snapshot, or a
protocol/format version. `.schem` selects Sponge and `.schematic` selects
MCEdit; when both exist, callers must select the format explicitly. Selection
requires the requested pack, schematic, and exact release and never falls back
to another pack, format, or version. The catalogue rejects unsafe path
segments and symlinks and confirms discovered paths remain canonical under the
configured root. A missing directory or a directory with no compiled files
returns an empty catalogue with a structured warning; it is not populated
implicitly. Catalogue discovery does not inspect schematic bytes or replace
 the selected-format validation performed by the loader.

## NBT wire boundary

NBT input is copied into bounded private bytes before inspection or decoding.
Select exactly one wire encoding (`big`, `little`, or `littleVarint`); decoding
never retries another encoding. The default ceilings are 32 MiB of input or
inflated gzip output, depth 128, one million work visits, and one million
aggregate array elements. Shared-memory input, nested gzip, `__proto__` compound
members, malformed wire data, and trailing document bytes are rejected before
the isolated typed tree is returned. Decoding does not trust or permissively
reparse failed input.

These byte, depth, and work bounds are structural limits, not a wall-clock
deadline. Gzip uses Node's bounded gunzip behavior, but the runtime does not claim
strict validation of every gzip framing detail. Security checks apply at
untrusted file/path/archive ingress; the runtime does not add archive ingestion
solely to expose a Zip-Slip check. NBT decoding itself accepts bytes, not archive
entries or paths.

Example configuration:

```js
// settings.js
"schematics_dir": "./my-compiled-schematics"
```

An environment override takes precedence, for example:

```sh
SCHEMATICS_DIR=/srv/minecraft/schematics npm start
```

## Selected structure validation

The loader must explicitly select `sponge` or `mcedit`; format detection and
alternate-format retries are not performed. `readValidatedSchematicTree` only
accepts the isolated typed tree returned by `parseBoundedNbt`, then validates
the selected structure before returning normalized dimensions, palette states,
voxel indices, and structured warnings. Caller-created decoded objects do not
inherit the parser's provenance. Sponge validation requires v2 and a positive
`DataVersion`. A present `Offset` must be an intArray of three signed integers;
the optional `Metadata.MindcraftAnchor` must be an intArray `[x, y, z]` within
the declared grid. Compiler-shape checks for `Offset`, `BlockEntities`, and
`Entities` remain opt-in with `compilerShape: true`.

Both readers require an exact numeric Java release and a matching active
registry with an explicit positive `DataVersion`; a format revision or release
alias cannot establish compatibility. Sponge's `DataVersion` must match the
active registry, and every palette block/property must exist in that registry.
MCEdit structures must also carry a matching `DataVersion` before conversion;
classic legacy files without one are rejected because their source release
cannot be established. MCEdit conversion requires an explicitly supplied
legacy mapping table and consults only own entries, first exact `ID:metadata`,
then own `ID:0`. The latter is reported as semantically uncertain; missing or
inherited mappings reject the file. These checks and synthetic tests do not
claim coverage for a real Java release registry or visual/live placement.

Sponge placement composes its format Offset and optional authored anchor once.
With an anchor, the declared-grid-local pivot is placed at the requested target:
`world = target + T(cell + Offset) - T(anchor + Offset)`. Without custom anchor
metadata, the declared grid minimum remains at the target and Offset cancels as
the implicit grid-origin pivot: `world = target + T(cell + Offset) - T(Offset)`.
Third-party `.schem` files without `Metadata.MindcraftAnchor` use this no-anchor
path; the loader remains strict to the selected Sponge v2 format and never
retries another format. These placement transforms do not add command-level
rotation or reflection options.

## Runtime release and registry

Runtime transformations require an exact numeric Java release (for example
`1.21.6`), not an alias, snapshot, protocol version, or format revision. The
active-registry adapter retains the connected bot's `version` and canonical
`bot.registry` object; it does not import another release registry or use a
hardcoded supported-version list.

Transforms accept only an adapter created from that active bot and require an
exact version match. The injected canonical block definitions must provide a
bounded `schematicStates` table (`{ stateId, properties }` entries) whose IDs
resolve back to the same `blocksByStateId` definition. Invariant properties and
the coupled door `hinge` property must be explicitly classified on the block
definition; facing, axes, and cardinal connection keys use their named
direction semantics. Unknown states and properties fail closed—block names are
never used to guess semantics. Rotations (`rotate90`, `rotate180`, `rotate270`)
and reflections (`reflectX`, `reflectZ`) operate on every cell, including air,
with a one-million-cell bound. Focused transform tests use synthetic registries
and do not establish coverage for a real Java release or live placement.

## Prerequisites and checks

The focused configuration/registry and catalogue tests use only the built-in
Node test runner and have no dependency-installation prerequisite. Use Node.js
18 or 20 LTS as recommended by the project; these tests use no application
dependencies. The bot itself still uses the dependencies declared in
[`package.json`](../package.json), installed with `npm install` as described in
the main README.

From the repository root:

```sh
node --test test/schematic/config.test.mjs
node --test test/schematic/catalog.test.mjs
node --test test/schematic/nbt.test.mjs
node --test test/schematic/commands.test.mjs
npm run test:schematic
make help
make test-schematic
```

`npm test`, `npm run test:schematic`, `npm run test:agent`, and
`npm run test:all` include the nested `test/schematic/*.test.mjs` suite.
`npm run test:agent` then continues into its existing live-world agent tests;
those still need the configured Minecraft world. The nested synthetic tests
require no Minecraft server or API key, and their pass does not replace or imply
the live-world checks.

## Ownership and aggregate acceptance

The runtime owns schematic parsing, validation, planning, execution, recovery,
agent integration, and their tests. Compiler tooling and block/palette history
generators belong to the compiler owner; raw blueprint packs and compiled files
are supplied externally through `SCHEMATICS_DIR` and are not tracked here. The
ownership regression checks tracked path names only; it uses no hashes or fixed
content totals and does not mistake the runtime agent's own history module for
compiler history.

`npm run test:ownership` checks the repository ownership boundary and verifies
that each existing aggregate npm runner includes the complete
`test/schematic/*.test.mjs` glob. `npm run test:all` runs unit and schematic
regressions before the existing live-agent runner. Record the actual command
results, prerequisite blockers, and scoped Git status for the runtime acceptance
review; do not infer live placement, physics, visual fidelity, or complete
filesystem isolation from offline tests.

### Checkpoint 3 verification record

- `make help` — passed; confirmed the existing GNU Make targets and did not add a Makefile.
- `npm run test:ownership` — passed (both ownership and aggregate-selector checks).
- `npm run test:schematic` — passed (75 tests, 0 failures), including the new ownership tests.
- `npm run test:all` — timed out after 150 seconds (exit 124) while `tests/unit/sessions.test.js` waited for its Socket.IO connection to `localhost:8141`. No listener was present, and a direct localhost connection was refused; the reason no listener was present was not established. The run did not reach `node tests/agent/run.js`, so it provides no live-agent result.
- Scoped pre-review Git status on `feature/schematic-runtime`: modified `docs/SCHEMATICS.md`, `package.json`, pre-existing `settings.js` WIP; untracked `test/schematic/ownership.test.mjs`. No OpenSpec or `AGENTS.md` paths were included in the source scope.

This offline evidence does not establish live-server placement, physics, visual fidelity, or complete filesystem isolation. Aggregate acceptance is blocked pending an environment where the existing session socket test can connect; Checkpoint 3 remains open for review.

## Diagnostic symmetry

`analyzeSymmetry(schematic, { axis, plane, region, registry })` compares the
stored voxel states across a selected X or Z mirror plane. `region` is an
inclusive world-coordinate box (`{ min, max }`); omitted region/plane values use
the full schematic bounds and that region's center. An explicit region must fit
the schematic and be centered on the chosen plane. Every comparison uses the
active canonical registry's state-aware reflection, including directional
properties and coupled door hinges; unknown states or properties fail closed.
The result bounds retained difference samples while reporting the complete
mismatch count.

This is a read-only diagnostic, not a symmetry acceptance rule: intentional or
natural asymmetry is allowed. It reports stored schematic voxel geometry only;
it cannot determine authorship or infer vanilla neighbor updates, support,
physics, or live-world changes. Differences are not repair instructions and the
module exposes no mutation or auto-fix path. If a separately authorized future
workflow proposes a repair, its report must justify the source side and local
region, state the reference-evidence status, enumerate exact old-to-new edits,
and define safe thresholds before any mutation. Those requirements are not an
approval flag or a claim that the source side is correct.

## Balanced site planning

`planBalancedSchematicSite(bot, schematic, options)` ranks only a complete,
transformed cell plan and never edits the world. Defaults are a circular radius
of 4, strict obstruction threshold of 9 (eligible candidates have fewer than 9
obstructions), stepped sampling at step 2, and first-valid selection in stable
nearest-first coordinate order. Candidates are rejected when inspection is
uncertain or a protected/unsafe obstruction is observed. The hard search limits
are 250,000 world reads and 2 seconds; smaller budgets may be injected for
focused callers/tests, but limits cannot be raised. Interruption and connected
world identity are checked around reads and yields. A partial scan, budget
exhaustion, interruption, or world transition never returns a candidate.

`revalidateBalancedSchematicSite` is a separate read-only gate for a caller to
run immediately before any later mutation. It freshly checks world identity,
interruption, all selected cell states and attached data, and the conservative
protected-state checks; changed or unsafe evidence rejects the candidate. A
successful plan or revalidation is not mutation authority and this module does
not clear blocks. Block identifiers cannot establish whether ordinary terrain
was player-placed, and the protected-name heuristic is not a complete ownership
or gameplay-safety classifier. No live placement, physics, or visual-fidelity
claim follows from planner tests.

## Balanced execution and recovery

`executeBalancedSchematic(bot, schematic, options)` consumes a complete
transformed plan, freshly revalidates its exact volume immediately before edits,
then serializes edits in plan order. The full declared volume is preflighted
before any dig; unavailable, protected, unclassified, and non-allowlisted cells
fail closed. Clearing is restricted to a reviewed set of ordinary grass/fern and
flower blocks. Each selected plant is re-read immediately before digging and
must be air afterward before placement continues. The adapter must not start
parallel builder or inventory work. `settle` may wait for an edit to settle, and
the executor confirms each resulting state and the final build volume. This is
bounded local checking, not a Minecraft physics simulator or a promise about
neighbor effects outside the planned cells.

`clearSite: true` on the initial `!buildSchematic` call authorizes clearing only
for that active in-memory build. Without it, an entirely safe preflight that
finds allowlisted plants triggers one yes/no whisper to the player who started
the request; there is no dig before an affirmative reply. The reply expires
after 30 seconds, and decline, timeout, cancellation, or source/site/world
change stops clearing. A new request does not inherit the consent. The allowlist
classifies block types only: it cannot prove that a plant was naturally
generated rather than placed by a player. Protected or unknown states are never
covered by this confirmation.

Only one executor operation per bot can be active. Cleanup runs before an
eligible interruption can be returned. Recovery is an opaque in-memory handle
bound to the original source identity, origin, world/dimension, options, and
confirmed completed cells; resume uses the retained plan and requires fresh
site validation. Call `cancelSchematicExecution` for explicit stop/replacement;
death, disconnect, respawn, or changed world identity invalidates the handle.
Unconfirmed edits and cleanup failures invalidate recovery and remain reported
as failures. Temporary-interruption classification is supplied by the caller;
there is no detached retry loop or automatic revival of cancelled work.

## Agent commands

`!listSchematics` and `!buildSchematic` are registered in the existing agent
query/action lists. Listing prints the resolved content directory, exact
`<pack>/<schematic>@<release>` entries, selected format, validated native
declared width/height/depth, and catalogue warning codes. Catalogue discovery
uses the bounded parser and selected-format structural validator to read those
dimensions; malformed schematic data is not listed. Dimensions are display-only:
listing does not add duplicate file metadata, infer occupied bounds, or alter
the full declared grid used by planner and site validation. With no content it
reports an empty catalogue plus `missing-directory`; it does not invoke a
compiler or search another pack.

`!buildSchematic` takes `pack` and `name` from the catalogue and accepts an
optional `format` (`sponge` or `mcedit`) when more than one format matches, plus
an optional `clearSite: true` one-build intent. When no intent is supplied,
allowlisted plant obstructions require one yes/no confirmation from the
requesting player; the reply is not reusable or persisted. The
runtime selects only the bot's exact active Java release; there is no version,
pack, or format fallback. It loads the selected file from the same
`SCHEMATICS_DIR` configured above, uses the explicit `big` NBT encoding, runs
the selected-format reader and active-registry checks, and plans around the
bot's floored current position. It never compiles, imports source blueprints,
or changes the content directory. File input is bounded to 32 MiB and opened
without following a final-component symlink.

Reader warnings (including uncertain legacy metadata fallback) are printed with
their structured warning code. Unsupported MCEdit mappings, absent canonical
`schematicStates`, unknown state/property data, unavailable materials, unsafe
sites, and placement mismatches report failure rather than guessing. The
non-cheat adapter uses one direct Mineflayer placement at a time and does not
clear a changed or obstructed target; stateful blocks that the connected server
places differently from the requested state fail final state verification.
Creative/cheat placement and survival inventory/support requirements still
depend on the connected bot and server. These safeguards are not a gameplay
ownership classifier and do not prove visual fidelity or vanilla neighbor
physics.

## Survival material preview

Use `!previewSchematicMaterials` with the same `pack`, `name`, and optional
`format` selection to inspect a non-destructive survival material preview before
building. A survival `!buildSchematic` also emits the preview before starting
placement. The preview reads the active bot inventory and registry only; it does
not change source states, inventory, or world blocks.

Counts are intentionally limited to canonical, property-free block states whose
active block registry has exactly one numeric drop ID, and whose active item
tables resolve that ID to the exact same inventory item required by the current
single-cell placement adapter. Available quantities match inventory stack IDs,
not names alone. The runtime does not substitute similarly named items or use a
different release's registry. States with variants/properties, multipart or
ambiguous drop rules, missing active item identities, or mismatched placement
items are listed as unresolved without a guessed item requirement or a raw
state-count total. If the inventory API is unavailable, availability and
shortfall are reported as unknown rather than zero.

This is only a registry-backed acquisition summary. A listed item is not a
guarantee that the player can obtain it under current gameplay conditions, and
neither listed counts nor a complete preview guarantee that the server can place
the schematic or that placement will succeed.

An eligible hostile-combat, fire/lava, low-oxygen, or severe-recent-damage
interruption can retain the original source, origin, options, and confirmed
cells after cleanup. Repeating `!buildSchematic` with the same pack and name
resumes that in-memory operation after fresh validation; changing the selection
starts a replacement. `!stop`, another action, death, disconnect, or respawn
cancels pending work. No background recovery or cancelled-operation revival is
used. The classifier is deliberately based on observable bot state and may
decline recovery when the cause is ambiguous.

The synthetic integration test verifies catalogue discovery, command dispatch,
one-cell execution, eligible interruption/resumption, and explicit recovery
cancellation without a live Minecraft server. It is not evidence of live
placement, physics, or visual fidelity.

Focused recovery verification:

```sh
node --test test/schematic/recovery.test.mjs
```

Focused planner verification:

```sh
node --test test/schematic/planner.test.mjs
```

## Milestone 4.6 regression record

### Coverage audit

- Compiler Sponge v2 output has focused tests for optional declared-grid anchor serialization, preserved non-zero `Offset`, and invalid anchors in the sibling compiler's [`test_compilation.py`](../../mindcraft-schems/tests/test_compilation.py). Runtime coverage in [`anchor-placement.test.mjs`](../test/schematic/anchor-placement.test.mjs) checks strict Sponge v2 parsing, both anchor/no-anchor Offset formulas, malformed metadata, third-party `.schem` fallback, and coordinate/state bijection across rotations/reflections. The compiler test file was inspected for this audit but is not run by the runtime regression command below.
- [`commands.test.mjs`](../test/schematic/commands.test.mjs) checks native declared dimensions and no occupied-bounds display; [`planner.test.mjs`](../test/schematic/planner.test.mjs) independently checks all 12 declared cells, including air margins, through planning and site revalidation.
- [`shopping-list.test.mjs`](../test/schematic/shopping-list.test.mjs) checks exact active-registry item identity, required/available/shortfall counts, unresolved variants/multipart states, source-state preservation, and non-mutation of inventory/world.
- [`site-clear-consent.test.mjs`](../test/schematic/site-clear-consent.test.mjs) covers initial `clearSite: true` and one-shot yes/no confirmation, plus preflight rejection, decline/timeout/cancel, source/site/world changes, fresh per-cell reads, air verification, and interruption/recovery behavior.
- [`ownership.test.mjs`](../test/schematic/ownership.test.mjs) checks tracked runtime paths against compiler/history/blueprint/binary ownership and confirms all aggregate npm runners include the schematic test glob.

The seven guardrails were audited against the executable suite and implementation/docs: (1) local trust/no hash locks is supported by the path-ownership and transient-consent checks, but absence of every possible hash/approval mechanism is an audit, not an exhaustive test; (2) data-driven discovery is exercised by environment/config directory selection, exact-release selection, and synthetic content tests; (3) deterministic warned fallback and fail-closed security are exercised by format/registry, NBT, and site-clear tests; (4) bounded ingress and symlink rejection are exercised by NBT/catalogue tests, with no archive-ingestion subsystem claimed; (5) data-only extensibility is represented by synthetic compiler migration/pack tests, inspected but not executed here; (6) cohesive executable slices and aggregate inclusion are exercised by the schematic and ownership runners; and (7) use of the existing Node/Python/npm stack with no custom access-control registry or wrapper was verified by scope review, not by a dedicated runtime assertion. These checks do not prove complete filesystem isolation.

### Offline regression results

Required command, run from the runtime repository root:

```sh
npm run test:schematic && npm run test:ownership
```

- First run: `test:schematic` failed 4 of 110 cases (`environment SCHEMATICS_DIR takes precedence and catalogs synthetic packs and exact releases`, `configured relative paths resolve through the shared directory configuration`, `selection honors pack, exact release and format without fallback`, and `catalog validates each configured root and child path once`) with `Invalid NBT wire at 1: invalid root type`. Catalogue fixtures in [`catalog.test.mjs`](../test/schematic/catalog.test.mjs) wrote placeholder text where the catalogue now validates Sponge/MCEdit NBT dimensions; the chained ownership command therefore did not run. The fixture helper was corrected to generate minimal valid synthetic NBT only.
- Rerun after that fixture-only correction: passed, `test:schematic` 110/110 (0 failed) and `test:ownership` 2/2 (0 failed).
- The command is offline synthetic coverage only. Java is unavailable in the documented environment; live server/runtime placement was not exercised. No claim is made for real Java release support, live placement, vanilla physics, visual fidelity, or complete filesystem isolation. Ownership tests check tracked path names, not every untracked/ignored filesystem path.
