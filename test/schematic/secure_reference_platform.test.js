import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import test from 'node:test';

// Isolate builtin mocking in a child so no other test or real read inherits it.
for (const scenario of ['non-linux', 'missing-procfs', 'wrong-filesystem']) {
  test(`runtime and history reads fail closed with a diagnostic: ${scenario}`, () => {
    const script = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import assert from 'node:assert/strict';
      const platform = Object.getOwnPropertyDescriptor(process, 'platform'), statfs = fs.statfsSync;
      try {
      if (${JSON.stringify(scenario)} === 'non-linux') Object.defineProperty(process, 'platform', { value: 'darwin' });
      else {
        fs.statfsSync = () => { if (${JSON.stringify(scenario)} === 'missing-procfs') throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return { type: 0 }; };
        syncBuiltinESMExports();
      }
      const { readReference, schematicProvenance, provenanceAllowed } = await import('./src/utils/schematic/provenance.js');
      const { loadRelease } = await import('./schematics/tooling/history_registry.mjs');
      const message = /require Linux with accessible procfs \\/proc\\/self\\/fd.*refusing unsafe fallback/;
      await assert.rejects(readReference('package.json', { missing: true }), message);
      const result = await schematicProvenance('package.json');
      assert.equal(result.validationStatus, 'INVALID');
      assert.match(result.reason, message);
      assert.equal(provenanceAllowed(result, { allowNonvalidatedSchematic: true }), false);
      assert.throws(() => loadRelease('1.21.4'), message);
      } finally {
        Object.defineProperty(process, 'platform', platform);
        fs.statfsSync = statfs;
        syncBuiltinESMExports();
      }
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15000 });
    assert.equal(child.status, 0, child.error?.message || child.stderr || child.stdout);
  });
}
