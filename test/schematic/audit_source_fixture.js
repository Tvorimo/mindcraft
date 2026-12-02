// The manifest was generated from tracked source paths, not the working-tree
// inventory. Never copy a checkout lockfile or walk ignored directories.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../', import.meta.url));
const files = JSON.parse(fs.readFileSync(new URL('./audit_source_manifest.json', import.meta.url), 'utf8'));
export const syntheticLock = JSON.stringify({ name: 'audit-test-fixture', lockfileVersion: 3, requires: true, packages: {} }) + '\n';
export function auditSourceFixture({ pack1 = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schematic-audit-source-'));
  for (const name of files) {
    if (!pack1 && /(?:^|\/)pack1\//.test(name)) continue;
    const dest = path.join(root, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(source, name), dest);
  }
  fs.copyFileSync(path.join(source, 'package.json'), path.join(root, 'package.json'));
  fs.writeFileSync(path.join(root, 'package-lock.json'), syntheticLock);
  fs.symlinkSync(path.join(source, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  return root;
}
export function removeAuditSourceFixture(root) { fs.rmSync(root, { recursive: true, force: true }); }
