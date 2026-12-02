import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function read(relativePath) {
  return readFile(path.join(root, relativePath), "utf8");
}

test("modern protocol metadata documentation states its security limits", async () => {
  const guide = await read("schematics/DESTRUCTIVE_JAVA_1_21_4.md");
  const versionCheck = guide.split("\n\n").find((paragraph) => paragraph.includes("The new modern digging path"));
  assert.ok(versionCheck, "missing modern protocol version check");
  assert.match(versionCheck, /metadata check is a compatibility gate, not an integrity guarantee or a defense against compromised installed code/i);
  assert.match(guide, /malicious offline server can spoof the acknowledgements, block updates and nonce replies/i);
});

test("setup warns against publishing API keys and bot conversation history", async () => {
  const readme = await read("README.md");
  const setup = readme.split("## Install and Run")[1]?.split("# Configuration")[0];
  assert.ok(setup, "missing installation instructions");
  assert.match(setup, /\[!WARNING\][\s\S]*?API keys private and never publish them/i);
  assert.match(setup, /Bot histories and memory saved under `bots\/<bot-name>\/` may contain conversations; keep them private and do not publish them/i);
});

test("schematic guide links and generated per-build selectors agree with structured mappings", async () => {
  const guide = await read("schematics/README.md");
  const rootReadme = await read("README.md");
  assert.match(rootReadme, /npm run test:schematic/);
  assert.match(guide, /pack.*group.*id/i);
  assert.match(guide, /trusted|sender/i);
  assert.match(guide, /file id.*id.*file name.*file/is);
  for (const alias of ["schema", "schem", "scheme", "schematic"]) {
    assert.ok(new RegExp(`\\b${alias}\\b`, "i").test(guide), `missing ${alias} in guide`);
  }
  assert.match(guide, /npm run test:schematic/);
  const activeGuide = guide;
  for (const [, target] of activeGuide.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    // Pack-specific evidence links are checked by the relevant scoped suite.
    if (/^(?:[a-z]+:|#)/i.test(target) || /(?:^|\/)pack[1-9][0-9]*(?:_originals)?(?:\/|#|$)/i.test(target)) continue;
    assert.doesNotMatch(target, /:\d+(?:-\d+)?(?:#.*)?$/, `GitHub-broken guide link: ${target}`);
    const localPath = target.split("#", 1)[0];
    if (!localPath) continue;
    assert.ok(await import("node:fs/promises").then(({ access }) => access(path.resolve(path.dirname(path.join(root, "schematics/README.md")), localPath)).then(() => true, () => false)),
      `broken guide link: ${target}`);
  }

  const generator = await read("schematics/tooling/audit_batch.py");
  assert.match(generator, /item\.get\("group"\)/);
  assert.match(generator, /item\.get\("id"\)/,
    "the audit generator must use the manifest's separate group and id fields");

  const generatorCheck = spawnSync("python3", ["-B", "-c", `
import sys
sys.path.insert(0, 'schematics/tooling')
import audit_batch
audit = {'builds': [{'blueprint': {'path': 'schematics/blueprints/pack3/garden.json'},
    'schematic': {'path': 'schematics/schems/pack3/garden.schem'},
    'group': 7, 'id': 4, 'dimensions': [2, 1, 1], 'folder': '07',
    'non_air_count': 2, 'title': 'Garden',
    'checks': {'production_reader': {'result': 'PASS', 'compared_voxels': 2},
               'binary': {'result': 'PASS'},
               'deterministic_regeneration': {'result': 'PASS', 'exit_code': 0}}}]}
print(audit_batch.make_rows(audit, 'pack3')[0])
`], { cwd: root, encoding: "utf8" });
  assert.equal(generatorCheck.status, 0, generatorCheck.stderr || generatorCheck.stdout);
  assert.match(generatorCheck.stdout, /!buildSchematic\("pack3:7:4"\)/);
});

test("active guide links use GitHub line anchors pointing to actual declarations", async () => {
  // FAQ, CI and script-guide changes are PR3/PR4-owned, not PR1 amendments.
  const guides = [
    "README.md", "schematics/README.md",
    "schematics/tooling/BLUEPRINT_TOOLING.md", "schematics/tooling/SYMMETRY.md",
    "schematics/tooling/PACK_MECHANICS.md", "schematics/tooling/validation/README.md",
    "schematics/tooling/block_history/README.md",
  ];
  const anchors = new Set();
  for (const guide of guides) {
    let text = await read(guide);
    // Fenced examples are not active Markdown links.
    text = text.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, "");
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target)) continue;
      assert.doesNotMatch(target, /:\d+(?:-\d+)?(?:#.*)?$/, `${guide}: ${target}`);
      const match = target.match(/^([^#]+)#L(\d+)(?:-L(\d+))?$/);
      if (!match) continue;
      anchors.add(`${match[1]}#L${match[2]}`);
      const file = path.resolve(path.dirname(path.join(root, guide)), decodeURIComponent(match[1]));
      const lines = (await readFile(file, "utf8")).split("\n");
      const start = Number(match[2]), end = Number(match[3] ?? match[2]);
      assert.ok(start > 0 && end >= start && end <= lines.length, `${guide}: ${target}`);
      const declaration = lines.slice(start - 1, end).join("\n");
      if (file.endsWith("/actions.js")) assert.match(declaration, /name: '!(?:buildSchematic|stop|newAction)'/, target);
      if (file.endsWith("/queries.js")) assert.match(declaration, /name: '!listSchematics'/, target);
      if (file.endsWith("/reader.js")) assert.match(declaration, /function readSchematic/, target);
    }
  }
  for (const required of ["src/agent/commands/actions.js#L523", "src/agent/commands/queries.js#L232", "src/utils/schematic/reader.js#L273"])
    assert.ok(anchors.has(required), `missing PR1 implementation reference: ${required}`);
});
