import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { test } from "node:test";
import { planCrates } from "../scripts/crates.mjs";

const root = resolve(import.meta.dirname, "../../..");
const sdk = { BIN: "bin", DEPS: "core,access,alloc,os,std" };
function plan(name) {
  const dir = `${root}/tests/programs/${name}`;
  return planCrates(dir, readFileSync(`${dir}/BUILD.bazel`, "utf8"), root, sdk);
}
const names = paths => paths.map(path => basename(path));

test("the verdict sees every dependency once while each crate checks only its direct imports", () => {
  const { crates } = plan("destructors/layers/app");
  assert.deepEqual(names(crates.map(c => c.path)), ["low", "mid", "app"]);
  assert.deepEqual(names(crates.at(-1).direct), ["mid"]);
  assert.deepEqual(names(crates.at(-1).below), ["low", "mid"]);
  const diamond = plan("destructors/diamond/top").crates;
  assert.deepEqual(names(diamond.at(-1).below), ["bottom", "left", "right"]);
  assert.deepEqual(names(diamond[2].direct), ["bottom"]);
});

test("two libraries named tree keep separate build artifacts", () => {
  const queue = plan("queue/app").crates.at(-1);
  const set = plan("set/app").crates.at(-1);
  assert.deepEqual(names(queue.below), ["tasks", "tree"]);
  assert.deepEqual(names(set.below), ["tree"]);
  assert.notEqual(queue.direct[0], set.direct[0]);
});

test("SDK add-ons, constant evaluation and foreign code are explicit", () => {
  const [noting] = plan("noting").crates;
  assert.equal(noting.constEval, true);
  assert.deepEqual(noting.direct, ["bin/library/bump/bump"]);
  assert.deepEqual(plan("boxes").crates[0].below, ["bin/library/arena/arena"]);
  assert.match(plan("assuming").excluded, /Foreign dependency in numbers/);
  assert.match(planCrates(root, 'program_test(deps = select({}))', root, sdk).excluded, /Computed/);
});
