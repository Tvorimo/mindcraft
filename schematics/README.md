## Schematic runtime developer notes

The [player guide](schematics/USER_GUIDE.md) is the sole player-facing manual for registered
commands, schematic configuration, placement modes, continuation, and safety
limits. This section records implementation boundaries and verification evidence
for contributors; schematic files/packs are supplied externally and are not
bundled here.

### Content discovery and validation

The runtime reads compiled content from `SCHEMATICS_DIR`, then
`schematics_dir` in [`settings.js`](settings.js), then the repository-root
`schematics/packs` directory. Relative paths resolve from the repository root;
the former `tmp/schematics` directory is available only when explicitly selected.
The shared
catalogue layout is
`<root>/<pack>/<schematic>/<exact-java-release>.schem` or
`<root>/<pack>/<schematic>/<exact-java-release>.schematic`. Releases are exact
numeric Java releases, not aliases, snapshots, protocol versions, or format
versions. `.schem` selects Sponge and `.schematic` selects MCEdit; ambiguous
formats require explicit selection. The catalogue rejects unsafe segments and
symlinks and does not fall back across pack, format, or release. Listing reads
validated native declared dimensions, not occupied bounds; planning and safety
checks retain the full declared grid including air margins.

NBT is copied into bounded private bytes before decoding, with explicit
`big`/`little`/`littleVarint` encoding and no retry on another encoding. Default
limits are 32 MiB input/inflated output, depth 128, one million work visits, and
one million aggregate array elements. Nested gzip, shared-memory input,
prototype-sensitive compounds, malformed data, and trailing document bytes are
rejected. These are structural/work bounds, not a strict wall-clock or complete
gzip-framing guarantee. Readers require the selected format, exact release, and
matching active registry/DataVersion; unknown states/properties fail closed.
MCEdit conversion needs an explicitly supplied legacy mapping and reports its
own-entry `ID:0` fallback as uncertain. These synthetic checks do not certify a
real Java registry or live placement.

Transforms use the connected bot's canonical registry, classify directional
properties (including coupled door hinges), and transform every cell including
air. Unknown state semantics are rejected rather than guessed from block names.
Sponge `Offset` and optional `Metadata.MindcraftAnchor` are composed once; a
custom anchor pivots the declared grid at the requested target, while the
no-anchor path targets the declared grid minimum. Rotation/reflection tests
verify coordinate/state bijection with synthetic registries; they do not prove
visual fidelity or in-world mechanics.

### Runtime boundaries

Balanced planning is read-only and bounded to 250,000 world reads and two
seconds; it selects only fully inspected candidates and revalidates fresh world
state before edits. Balanced clearing is limited to reviewed vegetation after
complete-volume preflight and per-cell rechecks; block names cannot establish
natural provenance. Raise is bounded to a 256-column footprint, height 64, rise
and foundation depth 32, 4,096 planned edits, 100,000 inspection reads, two
seconds, and 4,096 entities. It requires verified dimension bounds, support,
reach, and a complete safe plan before placing an air-only conservative dirt
foundation. Delicate never digs or relocates. These safeguards fail closed but
are not a physics simulator, ownership classifier, or guarantee of live server
placement. The active-registry material preview is read-only and leaves
unverified variants/multipart mappings unresolved; counts are not a guarantee of
obtainability or successful placement.

The latest-operation journal stores only exact selection/release/format,
orientation/mode, and selected grid minimum. It is one local shared record, not
per-bot history, approval, progress, source snapshot, world identity, or
ownership evidence. Continuation is explicit, reloads the remembered source,
checks the full volume at the saved site, and never searches or clears. No
startup replay or automatic cancelled-operation revival is implemented.

### Offline verification and live limits

Focused tests run with Node's built-in test runner and synthetic fixtures; they
need no Minecraft world, live content pack, or model/API key:

```sh
node --test test/schematic/config.test.mjs
node --test test/schematic/catalog.test.mjs
node --test test/schematic/nbt.test.mjs
node --test test/schematic/commands.test.mjs
npm run test:schematic
npm run test:ownership
```

Historical Milestone 4.6 offline evidence recorded 110/110 schematic tests and
2/2 ownership checks passing after correction of synthetic catalogue fixtures.
The same historical record reports `npm run test:all` timed out after 150 seconds
(exit 124) while `tests/unit/sessions.test.js` waited for Socket.IO at
`localhost:8141`; no listener was present, the direct connection was refused,
and the live-agent runner was not reached. The cause of the missing listener was
not established. Treat these as historical results, not current acceptance.
Offline tests do not establish live placement, physics, visual fidelity, support
for every real release, or complete filesystem isolation.

Current Milestone 5 offline acceptance evidence (2026-12-20):
`npm run test:schematic` passed 204/204 and `npm run test:ownership` passed 2/2.
Synthetic regressions cover relocation, delicate support preflight, latest journal
refresh, and generation-bound stop invalidation. These offline results do not
prove live Minecraft placement, physics, visual fidelity, or ownership; no live
server validation was performed.

To message a running agent from the terminal, use `node tests/talk.js <agent> "<message>"`. For the player-facing command names and chat syntax, use the [player guide](schematics/USER_GUIDE.md). Agent command handling in tests uses the existing named JSON-command interface; this developer README does not define a competing player command grammar.

Bots use commands by ending a response with a code block labeled `command` that holds JSON, like `{"name": "collectBlocks", "params": {"type": "oak_log", "num": 10}}`. Only these blocks run, so a bot can mention a command in its message without using it. Keep agent-side tests on this named JSON interface; use the player guide for human chat input.

## Three-Repository Build & Setup Workflow

The three checkouts are siblings under one parent: `mindcraft-blueprints` owns
source voxel JSON, manifests, and provenance; `mindcraft-schems` owns source
transformation; and the runtime consumes compiled packs. Blueprint validation
is source-only and writes no compiled files. The compiler demonstration below
uses only its tracked CC0 synthetic example; it is not a production blueprint.

Prerequisites: GNU Make; Python 3.10+ with its standard library for blueprint
validation and compiler tests; and Node.js 22/npm on Linux with readable
`/proc/self/fd` for runtime operations. Install runtime dependencies from the
runtime root with `npm install`. The offline checks below need no Minecraft
server, bot startup, model, or API key. Run the following from any of the three
repository roots; each `cd ../...` selects a sibling checkout:

```sh
cd ../mindcraft-blueprints && make validate
cd ../mindcraft-schems && make test
cd ../mindcraft-schems && make compile PACKS_DIR=examples/workflow TARGET_VERSIONS=fixture_gamma SOURCE_VERSION=fixture_alpha OUT_DIR=../mindcraft-pr001-runtime/schematics/packs
cd ../mindcraft-pr001-runtime && npm install
cd ../mindcraft-pr001-runtime && npm run test:schematic && npm run test:ownership
```

The tracked example declares source version `fixture_alpha` and compiles to
`fixture_gamma` (synthetic DataVersion `1003`); its direct-output filename is
`workflow-smoke__blueprints%2Fsmoke__fixture_gamma.schem`. From the compiler
root, `OUT_DIR=../mindcraft-pr001-runtime/schematics/packs` publishes directly
to the runtime's default `schematics/packs` directory. This verifies offline
publication only: the blueprint catalog records a real release/DataVersion for
which compiler mappings are not supported. Do not relabel this synthetic output
as real-release content or treat it as live-runtime compatible. Real use needs
explicit, validated compiler mappings and matching runtime registry metadata.

Compilation refuses to overwrite an existing file. Before cleanup, verify that
the exact output belongs to this example; remove only that file, never the pack
directory or other packs. From the runtime root, the demo-owned output is:

```sh
rm -- schematics/packs/workflow-smoke__blueprints%2Fsmoke__fixture_gamma.schem
```

Generated descendants of `schematics/packs` are ignored while the tracked
`.gitkeep` remains available. Check-ignore should accept the generated file and
not the placeholder. Runtime content defaults to `schematics/packs`; an explicit
`SCHEMATICS_DIR` environment override takes precedence over `schematics_dir` in
`settings.js`, and the former `tmp/schematics` location is available only when
explicitly selected. `make test-schematic` is narrower (configuration tests
only); use the full `npm run test:schematic && npm run test:ownership` gates
shown above. These deterministic offline gates do not certify live placement.
