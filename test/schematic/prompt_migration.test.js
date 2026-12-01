import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

const hash = text => createHash("sha256").update(text).digest("hex");
const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("historical feature request is preserved byte-for-byte in the technical appendix", () => {
  const text = read("schematics/README.md");
  const marker = "## Historical appendix: original feature request 001\n";
  const section = text.slice(text.indexOf(marker));
  assert.ok(text.includes(marker));
  const match = section.match(/\n````text\n([\s\S]*?)````\n/);
  assert.ok(match);
  assert.equal(hash(match[1]), "522a6cdc935ee036fe468e6029eff29ecd9d731349d11550852b38cf3cb06aeb");
});

test("both migrated image prompt payloads remain byte-for-byte unchanged", () => {
  for (const [file, marker, expected] of [
    ["schematics/screenshots/README.md", "Before using this prompt,", "10234aa807bfdecf04adc864018ea8b9ac01dd2eb425a263f34a7273dc183e9c"],
    ["schematics/screenshots/USER_GUIDE.md", "This file is the reusable instruction body", "7f0d0f97ec42ee1342a2125a8673ab5589608f60cc27c1c0968564658d79c0d1"],
  ]) {
    const text = read(file), start = text.indexOf(marker);
    assert.ok(start > 0, file);
    assert.equal(hash(`${text.slice(0, text.indexOf("\n"))}\n\n${text.slice(start)}`), expected, file);
  }
});
