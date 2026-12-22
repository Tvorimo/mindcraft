# Schematic Runtime Developer Guide

This guide covers runtime architecture, integration, and developer checks. The [player guide](USER_GUIDE.md) is the reference for player commands, examples, and detailed settings. The runtime consumes compiled schematic content supplied separately; it does not compile or download packs.

## Request and command integration

Schematic requests use the existing agent command path, not a separate task layer. `src/agent/commands/schematic-request.js` recognizes the player-facing request forms. The agent routes recognized requests through its existing command execution flow in `src/agent/agent.js` and `src/agent/commands/index.js`; `src/agent/commands/actions.js` registers build and material-preview actions, while `src/agent/commands/queries.js` registers catalogue listing. Execution and validation are implemented in `src/agent/library/schematic/`.

The runtime also retains its named JSON command interface for model-generated commands. Human chat syntax and the supported options belong in the [player guide](USER_GUIDE.md), rather than being duplicated here.

## Package patch

The Mineflayer integration patch is maintained at `patches/mineflayer+4.39.0.patch` and applied by the existing `patch-package` postinstall script. When intentionally changing the local Mineflayer dependency, regenerate the tracked patch from the runtime root with `npx patch-package mineflayer`; review the resulting patch and its impact on the runtime before updating it.

## Content discovery and validation

The content root is selected from the `SCHEMATICS_DIR` environment variable, `schematics_dir` in [`settings.js`](../settings.js), then the repository-root `schematics/packs` directory. Relative configured paths resolve from the runtime repository root. The older `tmp/schematics` path is not searched unless explicitly configured.

The catalogue layout is `<root>/<pack>/<schematic>/<exact-java-release>.schem` or `.schematic`. Releases are exact numeric Java release strings, not aliases, snapshots, protocol versions, or format versions. `.schem` selects Sponge and `.schematic` selects MCEdit; ambiguous formats require an explicit selection. Unsafe path segments and symlinks are rejected, and selection does not fall back to a different pack, format, or release. Listing reports validated declared dimensions; safety and placement checks retain the full declared grid, including air margins.

NBT input is copied into bounded private bytes before decoding. Reads enforce explicit encodings and resource bounds, reject malformed or unsafe structures, and do not retry with another encoding. These bounds constrain input and work but are not a strict wall-clock or complete gzip-framing guarantee. Readers validate the selected format and exact release against the active registry; unknown block states or properties fail closed. MCEdit conversion requires an explicit legacy mapping and reports its own-entry fallback as uncertain. Synthetic registry checks do not certify compatibility with every real release or live server.

Transforms use the connected bot's registry and preserve the complete grid, including air. Directional properties are transformed only when their semantics are known. Sponge `Offset` and optional `Metadata.MindcraftAnchor` are composed once; an authored anchor pivots the declared grid at the requested target, otherwise the target is the declared grid minimum.

Survival material preview can use an optional compiler shopping summary only after bounded parsing, exact release/DataVersion and active-registry checks, and exact comparison with the validated block-state frequencies. A fully resolvable summary compares aggregated inventory quantities before cell expansion; absent, malformed, stale, or unresolvable summaries fall back to scanning the complete validated grid without mixing partial summary counts. This optimization applies to preview only: builds continue to expand and transform the full grid and retain the existing ownership and placement checks. Summary counts describe the compiler's selected target, including synthetic targets; they do not make a synthetic release a supported or Java-compatible build target.

## Planning, mutation, and safety boundaries

Placement modes have distinct planning rules, documented for operators in the [player guide](USER_GUIDE.md). Planning and preflight validate a complete declared volume before mutation; read-only site selection does not itself modify the world. The executor rechecks relevant world state before edits and verifies resulting state. Work stops on interruption, changed world identity, incomplete inspection, or failed postconditions; uncertain partial work is reported, not automatically rolled back or retried.

These checks are bounded safeguards, not a physics simulator, ownership classifier, guarantee of placement, or proof that a block was naturally generated. Material previews are read-only, and item mappings or counts do not guarantee availability or successful placement. Offline tests do not establish live-world behavior.

## Developer verification and repository workflow

Run runtime checks from this repository root:

```sh
npm test
npm run test:schematic
npm run test:ownership
```

`npm test` runs both `tests/unit` and `test/schematic`. `npm run test:schematic` runs the schematic suite; `npm run test:ownership` runs the ownership checks. The Make target `make test-schematic` is narrower and is not a substitute for the npm schematic suite. No lint script is configured in `package.json`.

The sibling repositories have separate responsibilities and validation targets:

```sh
make -C ../mindcraft-blueprints validate
make -C ../mindcraft-schems test
```

The blueprints repository owns authored source, manifests, palette overrides, and provenance. The compiler repository owns source transformation and generated schematic output. This runtime owns its reader, validation, command integration, and placement behavior. Compiler and blueprint commands must be run in their respective sibling checkouts; running validation does not establish real-release compatibility or live placement behavior.

### Compile and try the tracked synthetic example

The sibling checkouts live alongside this runtime. The blueprint repository owns source voxel JSON, manifests, and provenance; its validation is source-only and does not publish compiled files. The compiler example uses a tracked synthetic fixture, not a production pack. The output path is relative to the compiler checkout and assumes the runtime checkout is named `mindcraft` or that `../mindcraft` from the compiler checkout is a symlink to the runtime checkout. Adjust the output path if your checkout uses another name. For these commands, run from the runtime root:

```sh
make -C ../mindcraft-blueprints validate
make -C ../mindcraft-schems test
make -C ../mindcraft-schems compile PACKS_DIR=examples/workflow TARGET_VERSIONS=fixture_gamma SOURCE_VERSION=fixture_alpha OUT_DIR=../mindcraft/schematics/packs
npm install
npm run test:schematic && npm run test:ownership
```

The example uses source version `fixture_alpha` and target `fixture_gamma` (synthetic DataVersion `1003`); its output is `workflow-smoke__blueprints%2Fsmoke__fixture_gamma.schem`. This checks offline publication only. The fixture's declared real release does not have compiler mappings, so do not treat the synthetic output as real-release content or live-runtime compatible. Real use requires explicit validated mappings and matching runtime registry metadata.

Compilation refuses to overwrite an existing file. Before removing generated output, verify the exact file belongs to this example; never remove the pack directory or other packs. The demo output path is `schematics/packs/workflow-smoke__blueprints%2Fsmoke__fixture_gamma.schem`. Generated descendants of `schematics/packs` are ignored while its tracked `.gitkeep` remains available. `make test-schematic` is narrower than `npm run test:schematic` and only runs configuration tests.
