# Schematic tests

The seven current schematic suites cover these areas:

| Suite | Purpose |
| --- | --- |
| `nbt-and-formats.test.mjs` | NBT wire and tree handling, schematic formats, and validated readers. |
| `catalog-and-registry.test.mjs` | Configuration, catalog discovery and selection, and registry adaptation. |
| `transforms-and-symmetry.test.mjs` | State and coordinate transforms and symmetry diagnostics. |
| `planner-and-search.test.mjs` | Candidate generation, placement planning, search, site validation, capabilities, grading, and raise planning. |
| `executor-and-scaffolding.test.mjs` | Execution, reach movement, scaffolding, and temporary blocks. |
| `recovery-and-memory.test.mjs` | Continuation and operation memory. |
| `commands-and-grammar.test.mjs` | Command parsing and dispatch, documentation, and suite inventory. |

## Run

```sh
npm test
npm run test:schematic
npm run test:ownership
make test-schematic
```

`npm test` runs the unit tests and all seven schematic suites. `npm run test:schematic` runs all seven suites; `npm run test:ownership` runs ownership-related cases from recovery and commands plus the standalone [`tests/ownership.test.mjs`](../ownership.test.mjs). The Make target delegates to `npm run test:schematic`. These suites use offline fixtures and test doubles. Passing them does not verify live Minecraft-world behavior, including server integration, physics, placement, reachability, or multiplayer behavior.

The separate live harness at [`tests/agent/schematic.js`](../agent/schematic.js) runs the production schematic load, evaluation, execution, placement, removal, and reach adapters against a configured server. Invoke it with `npm run test:agent:schematic -- --pack <pack> --name <name>`; optional `--host <host>` and `--port <port>` select the Minecraft server and default to `settings.host` and `settings.port` in the root settings file. These target overrides are applied to the harness's agent settings before bot initialization and do not change global defaults. Before site evaluation, it waits up to 10 seconds for every transformed-footprint chunk column to load; delicate mode includes a one-block X/Z support-neighbor margin. Explicit bounds constrain this readiness area, oversized footprints fail closed, and an omitted origin uses the same bounded footprint based at the bot position. Optional RCON `--teleport` and `--rcon-cleanup` require `MC_RCON_PASSWORD`. The RCON host defaults to `host.docker.internal` and the port to `25575`; explicit `MC_RCON_HOST` and `MC_RCON_PORT` overrides are validated independently of the Minecraft target. Cleanup additionally requires explicit inclusive `--bounds minX,minY,minZ:maxX,maxY,maxZ`. Cleanup bounds are checked before the bot connects and are limited to 1,050,000 blocks; air fills are split into protocol-sized chunks of at most 32,768 blocks. RCON is restricted to setting creative mode for the configured username, optionally teleporting that username within the bounds, and filling bounded regions with air. The harness is not part of the seven offline schematic suites.

For read-only anchor evidence, supply `--anchor x,y,z` outside the cleanup bounds. When both teleport and bounds are supplied without an anchor, the anchor defaults to the teleport X/Z and one block below the bounds' minimum Y. The harness emits a sanitized JSON status line on stdout with the last phase, anchor observations and comparison, RCON connection and command outcomes, bounded cleanup counts, and observed socket closes. Redirect stdout to a file under ignored `tmp/live-sandbox/` to retain the record; other output may precede the status line. An unavailable anchor or unconfirmed close is not proof of safety. Once RCON connects, bounded cleanup is attempted even if setup fails, but an unconfirmed gamemode never authorizes a build. Cleanup is confirmed only when every fill receives a recognized success reply; an empty-region or unrecognized reply remains unconfirmed, even if the region was already air. No server replies or credentials are included in the status. Offline evidence tests can be run with `node --test tests/agent/schematic-evidence.test.mjs`.

Before any RCON or build operation, the harness requires an entity-status 24 permission event for the bot's own entity. Statuses 25–28 reject operator permissions; unrelated or missing events do not attest non-operator status. A command tree alone is insufficient, and a detected operator command rejects attestation.
