import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../schematics/screenshots/convert.sh", import.meta.url));

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "screenshot-convert-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, "source space"), dst = path.join(root, "destination space"), bin = path.join(root, "bin");
  for (const dir of [src, dst, bin]) mkdirSync(dir);
  writeFileSync(path.join(bin, "convert"), '#!/bin/bash\n[[ $# == 8 && $1 == - && $2 == -auto-orient && $3 == -resize && $4 == "1536x1536>" && $5 == -strip && $6 == -quality && $7 == 85 && $8 == jpeg:- ]] || exit 8\nif [[ ${BARRIER:-} ]]; then : > "$BARRIER/ready"; while [[ ! -e $BARRIER/release ]]; do sleep 0.02; done; fi\ncat\nif [[ ${FAIL_CONVERT:-} ]]; then exit 7; fi\n', { mode: 0o755 });
  writeFileSync(path.join(bin, "identify"), '#!/bin/bash\n[[ $# == 3 && $1 == -format && $2 == %wx%h && $3 == jpeg:- ]] || exit 8\nprintf "%s" "${DIMENSIONS:-800x600}"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  return { root, src, dst, env, run: (extra = {}, source = src, destination = dst) =>
    spawnSync("bash", [script, source, destination], { env: { ...env, ...extra }, encoding: "utf8" }) };
}

test("conversion handles hostile names, extensions and no-clobber repeats", t => {
  const f = fixture(t);
  const names = ["-odd name.JPG", "quote'$(touch PWNED)\nline.jpeg", ".hidden.JpEg", "雪 🎨.jpg"];
  for (const name of names) writeFileSync(path.join(f.src, name), `input:${name}`);
  writeFileSync(path.join(f.src, "skip.png"), "untouched");
  writeFileSync(path.join(f.dst, "-odd name_tmp.jpg"), "user temporary file");
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  for (const name of names) {
    assert.equal(readFileSync(path.join(f.src, name), "utf8"), `input:${name}`);
    assert.equal(readFileSync(path.join(f.dst, `${name.slice(0, name.lastIndexOf("."))}_800x600.jpg`), "utf8"), `input:${name}`);
  }
  assert.equal(f.run().status, 1);
  assert.equal(readFileSync(path.join(f.dst, "-odd name_tmp.jpg"), "utf8"), "user temporary file");
  assert.equal(readFileSync(path.join(f.src, "skip.png"), "utf8"), "untouched");
  assert.equal(readdirSync(f.dst).some(name => name.startsWith(".screenshot-convert.")), false);
});

test("duplicate output, existing symlink and failed converter preserve user data", t => {
  const f = fixture(t);
  writeFileSync(path.join(f.src, "same.jpg"), "first");
  writeFileSync(path.join(f.src, "same.jpeg"), "second");
  const duplicate = f.run();
  assert.equal(duplicate.status, 1);
  assert.equal(readFileSync(path.join(f.src, "same.jpg"), "utf8"), "first");
  assert.equal(readFileSync(path.join(f.src, "same.jpeg"), "utf8"), "second");
  assert.equal(readFileSync(path.join(f.dst, "same_800x600.jpg"), "utf8"), "second");

  const other = path.join(f.root, "other"); mkdirSync(other);
  const protectedFile = path.join(f.root, "protected"); writeFileSync(protectedFile, "protected");
  symlinkSync(protectedFile, path.join(other, "same_800x600.jpg"));
  assert.equal(f.run({}, f.src, other).status, 1);
  assert.equal(readFileSync(protectedFile, "utf8"), "protected");
  const dangling = path.join(f.root, "dangling"); mkdirSync(dangling);
  symlinkSync(path.join(f.root, "missing"), path.join(dangling, "same_800x600.jpg"));
  assert.equal(f.run({}, f.src, dangling).status, 1);
  assert.deepEqual(readdirSync(dangling), ["same_800x600.jpg"]);
  const failed = path.join(f.root, "failed"); mkdirSync(failed);
  assert.equal(f.run({ FAIL_CONVERT: "1" }, f.src, failed).status, 7);
  assert.deepEqual(readdirSync(failed), []);
  assert.equal(f.run({ DIMENSIONS: "0x9999" }, f.src, failed).status, 1);
  assert.deepEqual(readdirSync(failed), []);
});

test("refuses input and directory symlinks and same-directory conversion", t => {
  const f = fixture(t);
  const original = path.join(f.root, "original"); writeFileSync(original, "original");
  symlinkSync(original, path.join(f.src, "link.jpg"));
  assert.equal(f.run().status, 1);
  assert.equal(readFileSync(original, "utf8"), "original");
  const link = path.join(f.root, "directory-link"); symlinkSync(f.dst, link);
  assert.equal(f.run({}, f.src, link).status, 1);
  assert.equal(f.run({}, f.src, `${link}/../destination space`).status, 1);
  assert.equal(f.run({}, f.src, f.src).status, 1);
  assert.deepEqual(readdirSync(f.dst), []);
});

test("concurrent publishers cannot replace one another", async t => {
  const f = fixture(t);
  writeFileSync(path.join(f.src, "race.jpg"), "original");
  const launch = () => new Promise((resolve, reject) => {
    const child = spawn("bash", [script, f.src, f.dst], { env: f.env, stdio: "ignore" });
    child.on("error", reject); child.on("close", resolve);
  });
  const results = await Promise.all([launch(), launch()]);
  assert.deepEqual(results.sort(), [0, 1]);
  assert.equal(readFileSync(path.join(f.dst, "race_800x600.jpg"), "utf8"), "original");
  assert.equal(readFileSync(path.join(f.src, "race.jpg"), "utf8"), "original");
  assert.deepEqual(readdirSync(f.dst), ["race_800x600.jpg"]);
});

async function pausedConversion(t, f, extra = {}) {
  const barrier = path.join(f.root, "barrier"); mkdirSync(barrier);
  const child = spawn("bash", [script, f.src, f.dst], {
    env: { ...f.env, ...extra, BARRIER: barrier }, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stderr }));
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const deadline = Date.now() + 5000;
  while (!existsSync(path.join(barrier, "ready"))) {
    if (child.exitCode !== null || child.signalCode !== null) assert.fail(`converter exited early: ${stderr}`);
    if (Date.now() > deadline) assert.fail(`converter barrier timed out: ${stderr}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return { child, done, release: () => writeFileSync(path.join(barrier, "release"), "") };
}

test("a forged temporary-path rename and symlink cannot redirect writes or cleanup", async t => {
  const f = fixture(t);
  const original = path.join(f.src, "input.jpg"); writeFileSync(original, "original");
  const unrelated = path.join(f.root, "unrelated"); mkdirSync(unrelated);
  const canary = path.join(unrelated, "image.jpg"); writeFileSync(canary, "canary");
  const paused = await pausedConversion(t, f, { FAIL_CONVERT: "1" });
  // Anonymous inodes have no temp directory to rename. Forge the old scheme's
  // path and perform the exact rename/symlink attack while the writer is paused.
  assert.deepEqual(readdirSync(f.dst), []);
  const fake = path.join(f.dst, ".screenshot-convert.attacker");
  mkdirSync(fake); writeFileSync(path.join(fake, "image.jpg"), "decoy");
  renameSync(fake, `${fake}.moved`); symlinkSync(unrelated, fake);
  paused.release();
  assert.equal((await paused.done).code, 7);
  assert.equal(readFileSync(canary, "utf8"), "canary");
  assert.equal(readFileSync(path.join(`${fake}.moved`, "image.jpg"), "utf8"), "decoy");
  assert.equal(readFileSync(original, "utf8"), "original");
  assert.deepEqual(readdirSync(f.dst).sort(), [".screenshot-convert.attacker", ".screenshot-convert.attacker.moved"]);
});

for (const fail of [false, true]) {
  test(`destination parent replacement cannot redirect ${fail ? "failure cleanup" : "publication"}`, async t => {
    const f = fixture(t);
    const original = path.join(f.src, "input.jpg"); writeFileSync(original, "original");
    const unrelated = path.join(f.root, "unrelated"); mkdirSync(unrelated);
    const canary = path.join(unrelated, "image.jpg"); writeFileSync(canary, "canary");
    const protectedOutput = path.join(unrelated, "input_800x600.jpg"); writeFileSync(protectedOutput, "protected");
    const paused = await pausedConversion(t, f, fail ? { FAIL_CONVERT: "1" } : {});
    const moved = `${f.dst}.moved`;
    renameSync(f.dst, moved); symlinkSync(unrelated, f.dst);
    paused.release();
    const result = await paused.done;
    assert.equal(result.code, fail ? 7 : 0, result.stderr);
    assert.equal(readFileSync(canary, "utf8"), "canary");
    assert.equal(readFileSync(protectedOutput, "utf8"), "protected");
    assert.equal(readFileSync(original, "utf8"), "original");
    assert.deepEqual(readdirSync(moved), fail ? [] : ["input_800x600.jpg"]);
    if (!fail) assert.equal(readFileSync(path.join(moved, "input_800x600.jpg"), "utf8"), "original");
  });
}

test("renaming a destination ancestor cannot redirect publication", async t => {
  const f = fixture(t);
  const parent = path.join(f.root, "parent"); mkdirSync(parent);
  renameSync(f.dst, path.join(parent, "destination"));
  f.dst = path.join(parent, "destination");
  writeFileSync(path.join(f.src, "input.jpg"), "original");
  const unrelated = path.join(f.root, "unrelated"); mkdirSync(unrelated);
  mkdirSync(path.join(unrelated, "destination"));
  const canary = path.join(unrelated, "destination", "image.jpg"); writeFileSync(canary, "canary");
  const protectedOutput = path.join(unrelated, "destination", "input_800x600.jpg"); writeFileSync(protectedOutput, "protected");
  const paused = await pausedConversion(t, f);
  renameSync(parent, `${parent}.moved`); symlinkSync(unrelated, parent);
  paused.release();
  const result = await paused.done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(readFileSync(canary, "utf8"), "canary");
  assert.equal(readFileSync(protectedOutput, "utf8"), "protected");
  assert.equal(readFileSync(path.join(`${parent}.moved`, "destination", "input_800x600.jpg"), "utf8"), "original");
});

test("an output created during conversion is never replaced", async t => {
  const f = fixture(t);
  writeFileSync(path.join(f.src, "input.jpg"), "original");
  const paused = await pausedConversion(t, f);
  const output = path.join(f.dst, "input_800x600.jpg"); writeFileSync(output, "protected");
  paused.release();
  const result = await paused.done;
  assert.equal(result.code, 1, result.stderr);
  assert.equal(readFileSync(output, "utf8"), "protected");
  assert.equal(readFileSync(path.join(f.src, "input.jpg"), "utf8"), "original");
  assert.deepEqual(readdirSync(f.dst), ["input_800x600.jpg"]);
});

test("an unsupported anonymous-inode destination fails without a fallback", t => {
  const f = fixture(t);
  writeFileSync(path.join(f.src, "input.jpg"), "original");
  const result = f.run({}, f.src, "/proc");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(path.join(f.src, "input.jpg"), "utf8"), "original");
  assert.deepEqual(readdirSync(f.dst), []);
});

test("source replacement after opening cannot redirect the converter", async t => {
  const f = fixture(t);
  const original = path.join(f.src, "input.jpg"); writeFileSync(original, "original");
  const canary = path.join(f.root, "canary"); writeFileSync(canary, "canary");
  const paused = await pausedConversion(t, f);
  renameSync(original, `${original}.moved`); symlinkSync(canary, original);
  paused.release();
  const result = await paused.done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(readFileSync(path.join(f.dst, "input_800x600.jpg"), "utf8"), "original");
  assert.equal(readFileSync(`${original}.moved`, "utf8"), "original");
  assert.equal(readFileSync(canary, "utf8"), "canary");
});

for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) test(`${signal} during conversion preserves user files`, async t => {
  const f = fixture(t);
  writeFileSync(path.join(f.src, "input.jpg"), "original");
  writeFileSync(path.join(f.dst, "image.jpg"), "canary");
  const paused = await pausedConversion(t, f);
  paused.child.kill(signal);
  const result = await paused.done;
  assert.notEqual(result.code, 0);
  assert.equal(readFileSync(path.join(f.dst, "image.jpg"), "utf8"), "canary");
  assert.equal(readFileSync(path.join(f.src, "input.jpg"), "utf8"), "original");
  assert.deepEqual(readdirSync(f.dst), ["image.jpg"]);
});
