import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { holderBuildEnv, nativeHolderBuildsMatch } from "./native-holder-build.mjs";

const sourceSha = "a".repeat(40), targetSha = "b".repeat(40);
const outputs = {
  "v0/config.json": "{}",
  "v0/workers/default/worker.config.json": '{"name":"kova-backend"}',
  "v0/workers/default/bundle/entry.mjs": "export default {};",
  "v0/containers/kova-native-api/container.config.json": "{}",
};

async function fixture({ target = outputs, source = outputs, failBuild } = {}) {
  const tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), "kova-holder-test-"));
  const calls = [];
  const trees = new Map();
  const git = args => {
    calls.push(["git", ...args]);
    if (args[0] === "worktree" && args[1] === "add") trees.set(args[3], args[4]);
    return "";
  };
  const run = async (_command, args, options) => {
    calls.push(["run", args.at(-1).endsWith("build.mjs") ? "build" : "install", options]);
    if (!args.at(-1).endsWith("build.mjs")) return "";
    const tree = [...trees.keys()].find(item => options.cwd.startsWith(item));
    const files = trees.get(tree) === sourceSha ? source : target;
    if (failBuild === trees.get(tree)) throw new Error("build failed");
    for (const [name, content] of Object.entries(files ?? {})) {
      const file = path.join(options.cwd, ".cloudflare/output", name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
    return "";
  };
  const result = await nativeHolderBuildsMatch({ sourceSha, targetSha, run, git, tmpdir,
    baseEnv: { PATH: "/usr/bin", HOME: "/home/runner", CLOUDFLARE_API_TOKEN: "never-forwarded",
      GITHUB_TOKEN: "never-forwarded" } });
  const leftovers = await fs.readdir(tmpdir);
  await fs.rm(tmpdir, { recursive: true, force: true });
  return { result, calls, leftovers };
}

test("an identical holder build from both commits is accepted", async () => {
  const { result, calls, leftovers } = await fixture();
  assert.equal(result, true);
  assert.deepEqual(calls.filter(call => call[0] === "git" && call[2] === "add").map(call => call[5]),
    [sourceSha, targetSha]);
  assert.deepEqual(calls.filter(call => call[0] === "run").map(call => call[1]),
    ["install", "build", "install", "build"]);
  assert.equal(calls.filter(call => call[0] === "git" && call[2] === "remove").length, 2);
  assert.deepEqual(leftovers, [], "both worktrees and the workspace are removed");
});

test("builds run without deployment credentials and with the same placeholder identity", async () => {
  const { calls } = await fixture();
  for (const [, , options] of calls.filter(call => call[0] === "run")) {
    assert.deepEqual(options.env, { ...holderBuildEnv, PATH: "/usr/bin", HOME: "/home/runner" });
  }
});

test("any byte, missing or extra file in the holder build keeps the release blocked", async () => {
  for (const target of [
    { ...outputs, "v0/workers/default/bundle/entry.mjs": "export default { changed: true };" },
    { ...outputs, "v0/workers/default/extra.mjs": "" },
    Object.fromEntries(Object.entries(outputs).filter(([name]) => name !== "v0/config.json")),
  ]) {
    assert.equal((await fixture({ target })).result, false);
  }
});

test("an empty or failed build never counts as identical", async () => {
  assert.equal((await fixture({ source: {}, target: {} })).result, false);
  const failed = await fixture({ failBuild: sourceSha });
  assert.equal(failed.result, false);
  assert.deepEqual(failed.leftovers, []);
});
