import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const installer = path.join(path.dirname(fileURLToPath(import.meta.url)), "security/install.mjs");
const nativeProject = "deploy/cloudflare-native";
const outputDirectory = ".cloudflare/output";
const requiredOutputs = ["v0/workers/default/bundle/entry.mjs", "v0/workers/default/worker.config.json", "v0/config.json"];

// Same placeholder identity for both builds: only the code and toolchain may differ.
// These values reach no Cloudflare account; the comparison never deploys.
export const holderBuildEnv = Object.freeze({
  KOVA_BUILD_SHA: "a".repeat(40),
  KOVA_NATIVE_CORE_SOURCE_SHA: "b".repeat(40),
  KOVA_NATIVE_CORE_IMAGE: `registry.cloudflare.com/47d850c847503be3597dc7165cfea177/kova-native-api:${"c".repeat(12)}`,
  KOVA_HYPERDRIVE_APP_ID: "1".repeat(32),
  KOVA_HYPERDRIVE_PRIVILEGED_ID: "2".repeat(32),
});

async function readTree(directory, prefix = "") {
  const files = new Map();
  for (const entry of await fs.readdir(path.join(directory, prefix), { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) {
      for (const [name, bytes] of await readTree(directory, relative)) files.set(name, bytes);
    } else if (entry.isFile()) {
      files.set(relative, await fs.readFile(path.join(directory, relative)));
    } else {
      throw new Error("Unexpected native holder build output");
    }
  }
  return files;
}

function sameTree(left, right) {
  if (requiredOutputs.some(name => !left.has(name))) return false;
  if (left.size !== right.size) return false;
  for (const [name, bytes] of left) {
    if (!right.get(name)?.equals(bytes)) return false;
  }
  return true;
}

/**
 * True only when the shared settings holder built from `targetSha` is
 * byte-identical to the one built from `sourceSha` (the reviewed, running
 * holder). Each build runs in its own clean worktree with a clean `npm ci`, no
 * deployment credentials and the same placeholder identity. Any error, missing
 * output or difference returns false so the caller keeps blocking (ADR-051).
 */
export async function nativeHolderBuildsMatch({ sourceSha, targetSha, run, git,
  tmpdir = os.tmpdir(), baseEnv = process.env }) {
  // npm resolves symlinks (macOS /var -> /private/var); a non-canonical prefix
  // makes `npm ci` treat the project as a linked dependency and refuse to install.
  const workspace = await fs.realpath(await fs.mkdtemp(path.join(tmpdir, "kova-native-holder-")));
  const trees = [];
  try {
    const outputs = [];
    for (const [name, sha] of [["source", sourceSha], ["target", targetSha]]) {
      const tree = path.join(workspace, name);
      git(["worktree", "add", "--detach", tree, sha]);
      trees.push(tree);
      const project = path.join(tree, nativeProject);
      const env = { ...holderBuildEnv };
      for (const key of ["PATH", "HOME", "TMPDIR"]) if (baseEnv[key]) env[key] = baseEnv[key];
      await run(process.execPath, [installer, "--project", project],
        { cwd: tree, env, label: `Install ${name} native settings holder toolchain` });
      await run(process.execPath, [path.join(project, "build.mjs")],
        { cwd: project, env, label: `Build ${name} native settings holder for comparison` });
      outputs.push(await readTree(path.join(project, outputDirectory)));
    }
    return sameTree(outputs[0], outputs[1]);
  } catch {
    return false;
  } finally {
    for (const tree of trees) {
      try { git(["worktree", "remove", "--force", tree]); } catch { /* removed with the workspace below */ }
    }
    await fs.rm(workspace, { recursive: true, force: true });
    try { git(["worktree", "prune"]); } catch { /* best effort */ }
  }
}
