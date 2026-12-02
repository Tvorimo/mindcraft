# Validation evidence and scope

Files directly in this directory (including `pre_relocation_batch_validation.json`, `reader_baseline.json`, and the reader repair logs) are historical outputs captured before schematic assets, blueprints, tooling, and validation output were organized by `packN`. Their original commands, recorded paths, timestamps, hashes, and results are preserved as evidence and are not rewritten to suggest they ran against the current layout.

Pack-specific checked-in reports and reviews live under `schematics/tooling/validation/packN/`. For pack1, [`pack1/README.md`](pack1/README.md) distinguishes deterministic audit reports from historical snapshots: [`pack1/batch_validation.json`](pack1/batch_validation.json) is historical, not a current batch run. Fresh batch audits write to a new directory under `tmp/`, not over checked-in evidence. Use [`../BLUEPRINT_TOOLING.md`](../BLUEPRINT_TOOLING.md) for current commands and limitations.

The canonical pack-scoped [`pack1/build_logs/`](pack1/build_logs/) contains
two distinct evidence lineages: [`pre_relocation/`](pack1/build_logs/pre_relocation/)
records commands against pre-relocation paths, while
[`pack_organized/`](pack1/build_logs/pack_organized/) records commands against
pack-organized paths and includes wardrobe portal logs absent from the former.
The [inventory](pack1/build_log_inventory.json) records each former path, new
path and original SHA-256. It also lists historical report references whose
literal paths were already absent at migration; those references are not
rewritten or claimed to have existed at those paths. Log bodies remain unchanged.

## Historical inventory sidecars

The 58 active pinned historical variants have a distinct canonical
`historical-inventory-v1` provenance record and a SHA-256 checksum of that
record. The record contains only its exact repository-relative artifact path,
filename, release label, artifact SHA-256, pinned inventory SHA-256, and
`HISTORICAL_UNKNOWN` status. Runtime verification checks the pinned inventory,
regular non-symlink files, the checksum, exact canonical fields, inventory
membership, actual artifact bytes, Sponge structure and release DataVersion.
It rejects missing, damaged or incomplete pairs, including dangling symlinks.
Two missing names cannot be observed atomically, so absence is never sufficient
to authorize a historical artifact. To migrate a legacy installation, restore
both canonical sidecars from a trusted distribution matching the exact pinned
artifact and inventory; do not replace a damaged pair silently. Verify the
artifact hash and the sidecar checksum before restoring, and investigate any
mismatch. Until the complete pair is restored the artifact is invalid. Unlisted
paths cannot acquire historical status by copying a record. The inventory also
retains former unversioned paths as evidence, not new selectable variants.

Runtime provenance and generated release-history reads require Linux,
descriptor-relative no-follow support and accessible procfs at `/proc/self/fd`.
This applies to schematic listing/selection/building as well as history-based
conversion, Python compilation and binary validation, and pack/symmetry audits.
The requirement applies inside containers too; Windows and macOS execution of
these paths is not supported. Unsupported or uncertain reads fail closed.
See the [tooling prerequisites](../BLUEPRINT_TOOLING.md) for the reason and
other dependencies.

These hashes are integrity checks, **not signatures**. Inventory membership and
format checks are not certification, a source reproduction, a compiler run,
authorship evidence, registry/legal-state validation, or live-placement proof.
Original authorship and compilation are unknown. Historical status is allowed
under the normal warning policy but never satisfies strict-only mode; consent
for nonvalidated derivatives does not upgrade it. Strict sidecars have their
separate independent content and blueprint checks, which also do not prove
authorship or compiler execution. Sidecars are runtime integrity policy, not
disposable logs; do not delete or overwrite them to bypass a failure.
