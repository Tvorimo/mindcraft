# Generic CI temporary-lifecycle utilities

These standalone utilities supervise commands and isolate their temporary and
user-directory environment. They do not start services, manage external
resources, or integrate with any application-specific workflow.

## Requirements

Linux with procfs, child-subreaper and pidfd support, mount-safe `openat2`, a
writable direct `/tmp`, Node.js with its built-in test runner, and Python 3 with
the standard library. Missing kernel capabilities or restrictive environments
can cause a fail-closed result.

## Supervised temporary root

Run `node ci/run_with_temp_root.mjs -- command [arguments...]` to create a
private root and environment for a command. Nested invocations validate the
inherited context and acquire their own lease. The owner waits for supervised
descendants and borrowers before mount-safe cleanup. `--check` verifies an
inherited context and active lease; it does not create one.

Identity changes, uncertain supervision, outstanding leases, mounts, or unsafe
cleanup cause failure and may leave the root for inspection. This is not a
security boundary against hostile processes running under the same UID, and it
does not track resources outside the temporary root. Cleanup reserves all names
beginning `.mindcraft-ci` throughout the tree, except for the known lifecycle
entries at the root. Any other such entry, including legacy retention, stores,
or registry entries, is refused regardless of its type or contents. Cleanup
also rejects identities with missing, duplicate, malformed, or unknown fields.
This generic implementation has no protocol for validating or releasing legacy
resources: even an empty legacy directory or registry requires investigation,
not automatic deletion. Files with arbitrary, unreserved names cannot be
recognized as external-resource records. Do not remove a retained
root until its processes, leases, mounts, and any external resources are fully
understood. The error output includes the root, marker and identity needed for
manual investigation. After independently resolving the uncertainty, the
supervisor's `--cleanup` operation can retry cleanup with the original
`MINDCRAFT_CI_TMP_ROOT`, `MINDCRAFT_CI_TMP_MARKER`, and
`MINDCRAFT_CI_TMP_IDENTITY` environment values. It still performs identity,
lease, and mount-safety checks; do not fabricate or remove lease records unless
their owners are known to be gone. The generic retry cannot resolve legacy or
unknown resource metadata; use an independently verified resource-specific
recovery protocol, not removal of evidence as a shortcut.

## Deferred PR5 replay limitation

The preserved deferred artifact's `replay-from-generic.patch` and its manifest
describe generic tree `dab84c22d3225808e5327f119e258f8ac0a9ed6a`, before these
cleanup safety changes. It is not an exact replay for this candidate. Its
shared-file changes replace the generic wrapper, supervisor, documentation,
and tests with the older PR4 versions; forcing or applying it wholesale would
lose the newer fail-closed protections. The artifact's `original-pr4.patch`
and original commit `35f06a6b32e484ddf34d4c963f199dfb21c6a5a7` preserve the
old registration, registry, release, storage-identity checks, and related
tests. Rebase those changes selectively onto the new tree, retain the generic
checks and their tests, and design and test an explicit safe resource recovery
protocol before allowing any legacy metadata to be cleaned. Revalidate the
resulting replay and its manifest; neither the old replay nor its prior test
logs establish correctness of the merged result.

## Offline tests

From the repository root, run:

```sh
PYTHONDONTWRITEBYTECODE=1 node --test test/ci-temp-root.test.js test/temp-root-containment.test.js test/temp-root-leases.test.js test/temp-root-retention.test.js test/short-socket-fixture.test.js
```

The legacy-context containment case is skipped unless an exclusively owned,
empty, mode-0700 direct `/tmp` directory is supplied. To include it, run:

```sh
root=$(mktemp -d /tmp/mindcraft-containment-test-XXXXXXXX)
MINDCRAFT_CONTAINMENT_TEST_ROOT="$root" PYTHONDONTWRITEBYTECODE=1 node --test test/temp-root-containment.test.js
rmdir "$root"
```

If a test fails, inspect a nonempty test directory rather than recursively
removing it. Abstract-socket checks are Linux-specific. The suite requires no
package installation, network access, service, or live external system.
