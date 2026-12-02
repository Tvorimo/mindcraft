# Schematic building

Use `!listSchematics` to inspect available versioned assets, and `!buildSchematic("pack1:02:01")` to build a selected asset. The numeric selector is pack, group, and stable file ID, not a sorted filename position. The direct command also accepts a contained filename or family selector and optional x, y, z coordinates together. Selection uses an eligible versioned artifact for the connected server; source bytes and validation provenance are checked before edits. Nonvalidated assets require explicit configuration consent.

Placement defaults to `delicate`, which refuses occupied or unsafe cells. `balanced` searches bounded nearby candidate sites and permits only narrowly reviewed obstruction types; `raise` builds a checked support and volume above the site. Optional cardinal orientation rotates the plan. Each mode fails closed if its state, physics, world identity, support, protocol, or verification requirements cannot be established. Balanced clearing requires detailed legacy dig acknowledgements. Destructive digging additionally supports only the reviewed Java 1.21.4 confirmation path described below. This is not a guarantee that every structure or server supports live placement.

New builds do not implicitly reuse matching blocks under the default continuation-detection policy. Explicit continuation requires fixed coordinates and delicate mode, either authenticated allowlisted human public chat under policy `allow` or separately scoped offline ingress under policy `ask` or `allow` below. Destructive placement additionally requires disabled insecure coding and a fresh bot not exposed to generated code. Eligible combat interruptions may resume only their own verified managed session; cancellation, replacement, world changes, uncertain edits, and unsafe state changes prevent recovery. A start notice records the origin and orientation before gameplay mutation, subject to chat privacy and mute settings.

Install the Node dependencies and the Python requirements (including `nbtlib`), then run the offline suite in a **clean disposable Git snapshot** as described below. It covers synthetic fixtures and does not substitute for a live-server placement, physics, or visual review. The tooling and validation directories contain asset provenance and historical reports.

The isolation tests need the snapshot's tracked inventory and ignore rules, not the developer checkout's Git metadata or private files. A source archive alone has no Git index; prepare a private, disposable snapshot from the exact tree to validate. For example, from a Git checkout with the intended changes already staged, using a POSIX shell:

```sh
TREE=$(git write-tree)
QA=$(mktemp -d)
chmod 700 "$QA"
git archive --format=tar "$TREE" > "$QA/source.tar"
mkdir "$QA/snapshot" "$QA/home"
tar -xf "$QA/source.tar" -C "$QA/snapshot"
cd "$QA/snapshot"
export HOME="$QA/home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
git init -q
git add -f --all
test "$(git write-tree)" = "$TREE" || { echo 'snapshot tree mismatch' >&2; exit 1; }
export SCHEMATIC_VALIDATION_TREE="$TREE"
```

Do not create a commit or use the developer checkout as the snapshot. The tree check must pass before installing dependencies; do not add installed or local files to the snapshot index. A Git-free archive can be used after initializing its own private index in the same way and checking against its independently supplied tree hash.

For a fresh validation on Linux with Node 22, Python 3, Git, build tools, local Node headers at `/usr/local`, and the native development libraries required by canvas and gl, continue in that snapshot. This installation step accesses the indicated public registries; review resolved packages and retain the generated lockfile and Python report for reproducibility. The Python requirements include an unpinned package.

```sh
: > "$QA/npm-user.npmrc"
: > "$QA/npm-global.npmrc"
export npm_config_userconfig="$QA/npm-user.npmrc" npm_config_globalconfig="$QA/npm-global.npmrc"
npm install --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
python3 -m venv "$QA/python-venv"
"$QA/python-venv/bin/python" -m pip install --requirement requirements.txt --only-binary=:all: --index-url https://pypi.org/simple --report "$QA/pip-report.json"
export PATH="$QA/python-venv/bin:$PATH" HISTORY_TEST_PYTHON="$QA/python-venv/bin/python"
export npm_config_offline=true
npm run postinstall
(cd node_modules/canvas && node ../node-gyp/bin/node-gyp.js rebuild --nodedir=/usr/local --jobs=2)
(cd node_modules/gl && node ../node-gyp/bin/node-gyp.js rebuild --nodedir=/usr/local --jobs=2)
```

After installation, run the suite offline with `npm run test:schematic`. Use independently verified network isolation or an externally enforced egress block if required; npm offline mode does not block other processes. These instructions do not themselves enforce network isolation. The native build commands use already-installed local headers rather than downloading prebuilt binaries.

#### Human-only destructive mode

Set `allow_insecure_coding` to `false` and explicitly list the Minecraft player's canonical name in `trusted_command_senders`, such as `["Builder"]`. Authenticated destructive ingress accepts ordinary verified public player chat on the connection described below. Send `Andy build id 01 from group 02 of pack1 via destructive mode`, or the direct public-chat command `Andy !buildSchematic("pack1:02:01", 100, 64, -20, "destructive")`. The narrowly scoped offline alternative is described below. Minecraft whispers, display-only chat events, and senderless/plugin/system messages never authorize commands. Conversation remains available without command authority.

The supported authenticated connection requires Microsoft bot authentication, an observed server encryption request explicitly setting `shouldAuthenticate: true` (Java 1.20.5+), completed encrypted login with the bot's UUID/name matching its Microsoft profile, and the connected server reporting secure-chat enforcement. The server/proxy must actually enforce authenticated online player identities and secure chat for all players; these checks are not an audit of a proxy or custom server's configuration. No setting-only override, name allowlist, encryption alone, or message signature alone establishes that deployment contract. Missing handshake evidence, older protocols, offline authentication, and unavailable player mappings fail closed for this authenticated route. There is no proxy/browser fallback.

The separate private offline ingress accepts only exact addressed native profileless public chat from an explicitly listed player, with insecure coding disabled and no previous generated-code exposure. It does **not** authenticate the name or authorize ordinary commands; an offline server can impersonate players. For a fixed-origin delicate continuation, `schematic_continuation_policy` `ask` resolves the selector, source hash and provenance, coordinates, orientation, settings and world before offering one random 128-bit, two-minute token. Reply with the bot address followed by `confirm schematic <token>` or `deny schematic <token>`. Bare yes, translations, model output, peers, socket relays, and rendered text cannot confirm. The token is single-use and bound to the requester, connection, bot and world; cancellation, replacement, death, reconnect, scope changes and expiry invalidate it. `deny` and `off` refuse explicit continuation.

Native confirmation under `ask`, or explicitly configured `allow` without a follow-up, enters the existing builder with a private one-use grant bound to the snapshot and scope. The builder still requires its normal validation, safety checks and server-observed placement confirmation; unsupported protocols fail before placement. Offline fixed-coordinate direct destructive requests can use an explicit `"destructive"` mode argument, or omit the mode if the operator explicitly configured `schematic_placement_mode` to `destructive`. This is scoped to that exact native request, not blanket command authority. Ordinary offline schematic requests also use the restricted native path; collision follow-ups remain unavailable. Offline Java 1.21.4 digging uses the same server-observed read-back protocol on a tracked live connection; consent does not bypass edit confirmation. Offline player names and the server are not cryptographically authenticated, and a malicious offline server can spoof all evidence. Existing authenticated continuation behavior is unchanged: `ask` has no authenticated approval flow and `allow` still requires an authenticated grant.

An eligible initial delicate occupied mismatch may produce a manual-review advisory only; it is not an approval request and cannot authorize edits. A collision follow-up still needs a private, one-use expiring approval bound to the original request and action lifecycle, re-resolution of the asset and provenance, and a fresh complete comparison of the approved plan and site evidence before any notice or gameplay write. Until those checks and their adversarial coverage are established, the mismatch remains a refusal. No classifier can determine whether terrain was naturally generated or owned. Other independently approved builds may stop after partial edits; earlier confirmed edits are not rolled back.

Java 1.21.4 profileless chat has no signed sender, timestamp or delivery ID. The offline server/proxy controls message and player mappings; allowlisted names can be impersonated. Tokens are visible in public chat and logs and provide no cryptographic identity, confidentiality, proof of human intent, or protection from a malicious server, proxy or player spoofing an allowlisted name. An exact sender/message pair is suppressed for five seconds per connection, with at most 256 live entries and a 1024 UTF-16-code-unit limit; a full cache or oversized message fails closed. This is bounded duplicate suppression, not replay protection: repeats can be suppressed unintentionally, and old requests can be replayed after expiry, reconnect or restart. Single-use tokens do not prevent a replayed initial request from producing a new prompt; admission and execution remain separate checks.

For each authenticated request, the gate requires the protocol's verified `playerChat` metadata, a sender UUID resolving uniquely and consistently through Mineflayer's known-player and UUID/name tables, and that canonical name matching the high-level label. Only the vanilla `minecraft:chat` type with its reviewed sender/content layout is accepted. The exact lower-level message object and unchanged body must accompany the high-level event; provenance is consumed once, never inferred from the label, and the live connection/player mapping is rechecked before execution. Unverified or profileless messages do not gain authenticated or general command authority; the separate offline admission above is the only exception for scoped operations. The regression fixtures exercise the installed protocol signature verifier, Mineflayer chat plugin, and production build engine, including an authenticated public-chat placement and no-action/no-write refusals. Login/server identity enforcement is represented by ordinary trusted-server fixtures, not live-server authentication certification. Authenticated ingress alone does not authorize digging: the separate protocol and server read-back checks described below also apply.

All native chat command authority is refused while insecure code generation is enabled or after generated code has received that bot: it can retain the mutable bot and emit events. Disable coding and restart the bot before using commands. The fifth direct argument selects the mode; omit it to use the configured default. An explicit balanced override remains balanced even when destructive is configured. Destructive uses the fixed nearby or direct-coordinate origin, not a balanced radius search. The normal selector, asset provenance, blocked-action and `only_chat_with` restrictions still apply. Missing, null, empty, malformed or nonmatching trusted-sender lists never authorize commands. Configured or detected bot peers, internal/system messages, model-generated commands/code, and the mindserver message proxy do not supply human ingress provenance. Translated messages are eligible only if the translated text is identical to the incoming text. Every authoritative public message must explicitly address one bot; unaddressed messages remain non-authoritative. Replay tracking is bounded and process-local, so the server must enforce replay protection across restarts. Missing or changed identity provenance adds a denial diagnostic without adding message content to that diagnostic; existing chat logging is unchanged.

Only registry-verified, stateless **dirt and plain stone** without attached block data can be removed as reviewed terrain mismatches, within the exact transformed schematic volume and subject to full site, entity, foundation, neighbor, physics, snapshot and final-write checks. The classifier cannot tell naturally generated terrain from player-placed dirt or stone. It does not authorize leaves, trees, arbitrary buildings, block entities, valuables, unknown/unloaded cells or unsupported target/neighbor states. Already-correct cells are preserved. A refusal or interrupted build does not automatically resume destructive work; earlier confirmed edits are not rolled back.

The reviewed native adapter requires **Mineflayer 4.39.0** and the required modern section-update and placement protocol features; other versions/capabilities fail closed. Placement requires ordered server observations of the reference and exact destination state. Legacy digging retains detailed position/status/state/success acknowledgements. **Java 1.21.4 is the only newly reviewed sequence-only digging version**: it requires the actual Mineflayer-loaded minecraft-protocol **1.68.0** client (checked at runtime, including nested dependencies; it is not locked by this project) and a live, observed login/play connection bound to the same bot, client, socket and world, private non-reused outbound sequences, a matching cumulative processing fence, an actual target-air packet/cache observation, and a fresh nonce-bound read-only server conditional confirming that exact target is air. It first probes the server's starting material and read permission before sending a dig. These vanilla read-only commands need **permission level 2** (normally operator permission); Creative alone is insufficient. Missing permission/response, denied or ambiguous clearing, stale observations, cancellation, or changed identity stop the operation. An unconfirmed dispatched edit quarantines further destructive edits on that bot until reconnect/restart; confirmed earlier edits are not rolled back. Other sequence-only versions, including 1.19–1.20.x, remain unsupported for digging and refuse before Creative setup. A placement-only plan retains its existing support only when every other check and ordered confirmation succeeds. See [exact protocol/vanilla evidence, fixture coverage and limitations](DESTRUCTIVE_JAVA_1_21_4.md). No live destructive experiment was used; this is not universal server/plugin or physics certification.

## Command trust and known peers

The default [`settings.js`](../settings.js) ships empty known-peer and trusted-command-sender lists. Missing, null, empty and malformed lists all deny commands. An operator must explicitly add intended senders and ensure the server/proxy enforces authenticated identities and secure chat. The separate chat-recipient filter can further restrict delivery.

The unified settings still use offline bot authentication, which cannot authorize native chat commands. A username allowlist is **not identity authentication**. Verified native public chat must also be explicitly addressed to the local bot and satisfy the authenticated-connection checks above; forwarded MindServer messages, whispers, peer labels and system labels cannot supply that provenance. Known-peer lists remain name-based and do not establish identity. Peer conversation remains possible, but model-generated commands are denied. The [offline provenance regression](../test/schematic/chat_provenance_offline.test.js) uses simulated authenticated-server evidence and does not certify a live server or proxy.

Insecure coding is disabled by default. Enabling it through the setting or any non-empty `INSECURE_CODING` variable (even `false`), unless a later `SETTINGS_JSON` override changes it, makes generated-code facilities such as [`!newAction`](../src/agent/commands/actions.js#L61) available to other application pathways and is high risk. Native chat command authority is denied while coding is enabled or after a bot has been exposed to generated code. Model-generated and internal-prompt commands are disabled regardless of that setting. [`!buildSchematic`](../src/agent/commands/actions.js#L523) does not require insecure coding; do not enable it merely to build a schematic.


See [continuation analysis](CONTINUATION_ANALYSIS.md) and [Java 1.21.4 destructive compatibility](DESTRUCTIVE_JAVA_1_21_4.md).

## Assets, generation and historical evidence

The pack1 manifest contains 30 families and 60 current variant streams. The 30 retired original schematics are absent from the current tree but can be recovered from historical commit `b63cf70`; their hashes were verified earlier. Frozen reports remain historical evidence, not a fresh reproduction or proof of live placement. See the [pack1 validation index](tooling/validation/pack1/README.md) and [blueprint tooling](tooling/BLUEPRINT_TOOLING.md).

For a new pack, create a blueprint and compile an explicitly versioned output such as `schematics/schems/<packN>/<prefixed_slug>.mc<MC_VERSION>.schem` with `--target-version <MC_VERSION>`. Preserve both provenance sidecars. Unsuffixed assets are not selectable. Use the documented compiler and validation commands in the tooling guide, and choose fresh output paths; existing assets must not be overwritten.

## Operator guide

This is a deterministic typed interface, not freeform interpretation of a description. Use the bot's actual name in place of Andy. List available choices with `Andy !listSchematics` in chat; a listed file may still fail safety or placement checks. For setup, see the [project README](../README.md); the policies and examples below describe this version of the schematic interface.

## Requirements and safety

Schematic listing, selection and building require Node.js 22 and Linux with a
mounted, accessible procfs at `/proc/self/fd` in the process's own environment,
including containers. Windows and macOS hosts are not supported for these
schematic paths; a Linux environment must independently meet the requirement.
If secure reads are unavailable, selection fails closed rather than bypassing
provenance. Conversion, compilation, validation and history-based audits share
this requirement; see the [tooling guide](tooling/BLUEPRINT_TOOLING.md).

Restrict who can interact with the bot using server access controls and the `only_chat_with` setting where appropriate. Name-based restrictions are not authentication, especially on offline servers; do not expose a bot with privileged commands to untrusted players. Grant only server-specific Creative and restoration permissions. Earlier confirmed edits are not rolled back on failure. Unsupported, unknown, unsafe or unloaded blocks and incompatible versions fail closed. The build is not a physics sandbox.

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

Descriptions before the selector do not check or change what the selected file contains, but recognizable replacement and continuation instructions are not silently treated as descriptions. For example, `build the unfinished building using id 1 from group 2 of pack2` is refused because continuation requires the separate fixed-coordinate form described above; `a model of the unfinished building`, a quoted description, or a selector filename remains inert for continuation detection. `using` or `via` may connect the description to the selector. Reserved selector words in descriptions must be inside balanced double quotes; only escaped double quotes and backslashes are supported. The numeric selector alone may have the exact suffix `instead of this unfinished building`, which is inert and does not remove, replace or locate the building. Other replacement/demolition requests are refused. Ordinary conversation without recognized selector intent may go to the model; recognized malformed, ambiguous, duplicate, injected or incomplete selectors fail closed. No arbitrary paraphrase is guaranteed.

## Placement and orientation

After the selector, use at most one `using` or `via` clause for `delicate`, `raise`, `balanced` or `destructive` mode. Delicate is the default fixed-origin mode and does not clear terrain. Raise searches upward and may add a dirt foundation. Balanced can search horizontally and clear only reviewed vegetation. Destructive mode has the additional authorization and terrain restrictions described above. All modes have conservative positive target and world safety checks.

Balanced mode alone permits space-separated assignments in any order: `radius=0..16`, `threshold=1..4097`, `strategy=all|stepped|bisect`, `step=1..16`, `policy=first_valid|exhaustive`, `bisect_depth=0..3`. The default values are respectively 4, 9, stepped, 2, first_valid and 2. Enum values must be lowercase. For example:

`Andy build id 1 from group 2 of pack1 using balanced mode radius=6 threshold=12 strategy=bisect step=2 policy=exhaustive bisect_depth=3`

An orientation clause can appear before or after the mode clause: `facing east`, `oriented south`, `rotate west`, `rotated to face north`, or `then rotate it towards face east`. Direction can be north/east/south/west or n/e/s/w, case-insensitively. North is the authored orientation; the other directions are successive clockwise quarter turns. Only one orientation and one mode clause are allowed. Rotated stateful targets are mostly unsupported; see the orientation restrictions in the placement documentation below. Coordinates refer to the transformed volume minimum, including air. Raise and balanced may relocate from the requested anchor.

At the start of an actual build the bot first persists the selected volume origin and orientation in a separate durable start-notice file, then writes the notice to the process console and, when enabled and available, attempts game chat. The origin is the minimum X, Y and Z corner of the entire rotated volume, including air: it is not the bot's position, an input file offset, or the bottom of a raise foundation. Raise can select a higher Y and balanced can select a different horizontal site. Write down the reported origin and orientation if you may need to continue later. Chat mute, disabled chat and private-recipient settings are respected; suppression or an attempted chat is reported without claiming delivery. An unavailable required chat transport or a synchronous console or durable-file error stops the attempt before gameplay changes; a failed file sync can leave a partial file. Console output can still be lost downstream without a synchronous error. A start notice is not proof of completion.

## Direct commands and continuation

Direct command arguments are positional: selector, x, y, z, mode, radius, threshold, orientation, strategy, step, policy, bisect depth. The valid arities are one or four through twelve; two and three are rejected because coordinates form a group. Omit trailing optional arguments or use `null` to inherit defaults. Supply all three finite coordinates or all three `null`; fractional direct coordinates are floored. Examples:

`Andy !buildSchematic("pack1:2:1")`

`Andy !buildSchematic("pack1:2:1", 100, 64, -20)`

`Andy !buildSchematic("pack1:2:1", null, null, null, "balanced", 6, 12, "east")`

Ordinary addressed natural-language builds do not accept coordinates. Explicit continuation uses the separate fixed-coordinate form and authorization requirements described above. The default policy detects and refuses implicit continuation; eligible combat recovery is separate and limited to its verified managed session. Cancellation, replacement, world changes and uncertain edits prevent recovery.

Use `Andy !stop` in chat to cancel; do not assume a request succeeded until the bot reports verification and the result is checked in-world. The in-game bot does not automatically interpret screenshots.

## Blueprint authoring and compilation

A blueprint is a JSON voxel description, not a schematic file. Start from a reviewed example in `schematics/blueprints/pack1/` and create a new file under `schematics/blueprints/<packN>/`. Record the exact Java `minecraft_version` and `data_version` for the target. Set positive `width_x`, `height_y`, and `length_z`; define a `legend` mapping single characters to complete namespaced block states. `layers[y][z][x]` lists bottom-to-top Y layers, each containing Z rows of X characters. Include every cell, including air, and ensure all row lengths and legend references match the dimensions.

Provide `expected_counts` by full block state, optional `non_air_count`, and `spot_checks` containing x, y, z and the expected character. The compiler checks these against the full volume. Include useful origin, source and assumption notes for reviewers; inspect support and state properties for the intended version. This minimal example represents stone next to air:

```json
{
  "minecraft_version": "1.21.4", "data_version": 4189,
  "width_x": 2, "height_y": 1, "length_z": 1,
  "legend": {"S": "minecraft:stone", ".": "minecraft:air"},
  "layers": [["S."]],
  "expected_counts": {"minecraft:stone": 1, "minecraft:air": 1},
  "non_air_count": 1, "spot_checks": [{"x": 0, "y": 0, "z": 0, "char": "S"}]
}
```

After installing the dependencies and meeting the secure-read requirement above, compile and validate with a fresh, version-suffixed output path. For example, with a repository-contained blueprint and an existing `pack2` output directory:

```sh
python3 schematics/tooling/compile_blueprint.py compile schematics/blueprints/pack2/example.json schematics/schems/pack2/example.mc1.21.4.schem --target-version 1.21.4
python3 schematics/tooling/compile_blueprint.py validate schematics/blueprints/pack2/example.json schematics/schems/pack2/example.mc1.21.4.schem --target-version 1.21.4
```

Compilation refuses existing outputs and creates provenance sidecars; retain both sidecars with the schematic. Do not overwrite existing assets. Follow the [blueprint tooling guide](tooling/BLUEPRINT_TOOLING.md) for version coverage, production-reader validation, pack-neutral audits, and conversion limitations. The Python validator compares the voxel data; it does not establish visual fidelity or successful live placement.

## Interrupted-build recovery

Stop and secure the area, then inspect the world and bot logs before taking further action. Confirm the server and world, source asset, reported origin and orientation. Start notices are stored under `bots/<bot-name>/logs/schematic-starts/` by default, or under the configured `MINDCRAFT_SCHEMATIC_LOG_ROOT`; they record an attempt, not completion. Preserve logs and do not assume partial changes were rolled back. Investigate permissions, chunks and errors, and manually assess remaining edits. Do not blindly rerun against a partial build or demolish it; explicit continuation and destructive placement have separate requirements described above. Only eligible combat interruptions of the same verified managed session may resume automatically; cancellation, world changes, uncertain edits or failed checks prevent recovery.
