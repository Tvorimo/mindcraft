import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { snapshotGitEnv, validationSnapshotTree } from "./validation_snapshot.js";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("operator guide documents blueprint structure and interrupted-build limitations", () => {
  const guide = readFileSync(new URL("../../schematics/README.md", import.meta.url), "utf8");
  for (const pattern of [/layers\[y\]\[z\]\[x\]/, /expected_counts/, /spot_checks/,
    /compile_blueprint\.py compile/, /compile_blueprint\.py validate/, /provenance sidecars/i,
    /30 retired original schematics.*b63cf70/i, /hashes were verified earlier/i,
    /not a fresh reproduction or proof of live placement/i, /schematic-starts/,
    /native confirmation under `ask`/i, /collision follow-ups remain unavailable/i, /eligible combat interruptions/i])
    assert.match(guide, pattern);
  assert.doesNotMatch(guide, /You are an expert Node\.js and Mineflayer developer|Historical appendix: original feature request 001/);
});

test("local development helpers are ignored without hiding runtime or generated history", () => {
  // The parent filters ignored files before creating the metadata-free fixture.
  if (process.env.SCHEMATIC_GENERIC_ISOLATION === "1") return;
  validationSnapshotTree(root);
  const ignored = ["USER_GUIDE.md", "schematics/USER_GUIDE.md", "schematics/screenshots/USER_GUIDE.md",
    "AGENTS.md", "nested/AGENTS.md", "openspec/config.yaml", "nested/openspec/config.yaml",
    "schematics/screenshots/README.md", "schematics/tooling/prompts/001-example.md",
    "schematics/tooling/block_history/.cache/example"];
  const retained = ["src/agent/agent.js", "src/models/prompter.js",
    "schematics/tooling/block_history/generated/index.json",
    "schematics/tooling/block_history/generated/releases/1.21.json"];
  const result = spawnSync("git", ["check-ignore", "--no-index", "-z", "--stdin"],
    { cwd: root, env: snapshotGitEnv(), input: [...ignored, ...retained].join("\0") + "\0", encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(new Set(result.stdout.split("\0").filter(Boolean)), new Set(ignored));
});
