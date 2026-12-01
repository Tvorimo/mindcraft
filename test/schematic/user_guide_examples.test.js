import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('user guide grammar table examples and refusals use the production parsers', async () => {
  const guide = await readFile(new URL('../../schematics/USER_GUIDE.md', import.meta.url), 'utf8');
  const examples = [...guide.matchAll(/^\|[^\n]*\| `(Andy[^`]+)` \|$/gm)].map(match => match[1]);
  assert.equal(examples.length, 7);
  const script = `
    import assert from 'node:assert/strict';
    import { parseAddressedSchematicRequest as parse } from ${JSON.stringify(new URL('../../src/agent/schematic_request.js', import.meta.url).href)};
    import { parseCommandMessage } from ${JSON.stringify(new URL('../../src/agent/commands/index.js', import.meta.url).href)};
    const examples = ${JSON.stringify(examples)};
    for (const text of examples) assert.ok(parse(text, 'Andy')?.selector, text);
    const balanced = 'Andy build id 1 from group 2 of pack1 using balanced mode radius=6 threshold=12 strategy=bisect step=2 policy=exhaustive bisect_depth=3';
    assert.equal(parse(balanced, 'Andy').placementOverrides.bisectDepth, 3);
    const base = 'Andy build id 1 from group 2 of pack1';
    for (const suffix of [' facing east using balanced mode radius=6', ' via balanced mode radius=6 facing east', ' then rotate it towards face east'])
      assert.ok(parse(base + suffix, 'Andy')?.selector, suffix);
    assert.deepEqual(parse('Andy continue file name gazebo of pack2 at 120 64 -30 facing east', 'Andy').coordinates, [120, 64, -30]);
    for (const text of [base + ' facing east facing west', base + ' using balanced mode radius=17', base + ' then build a tower', base + '; !stop()', 'Andy build file pack1/../secret.schem'])
      assert.ok(parse(text, 'Andy')?.error, text);
    for (const command of ['!buildSchematic("pack1:2:1")', '!buildSchematic("pack1:2:1", 100, 64, -20)', '!buildSchematic("pack1:2:1", null, null, null, "balanced", 6, 12, "east")'])
      assert.equal(typeof parseCommandMessage(command), 'object', command);
    for (const command of ['!buildSchematic("pack1:2:1", 1)', '!buildSchematic("pack1:2:1", 1, 2)'])
      assert.equal(typeof parseCommandMessage(command), 'string', command);
  `;
  const result = spawnSync(process.execPath, ['--experimental-loader', fileURLToPath(new URL('./commands-loader.js', import.meta.url)), '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
