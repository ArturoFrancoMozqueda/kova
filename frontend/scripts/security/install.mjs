// Single install entry point for every npm project (CI, release, Docker, local).
// The local picomatch backport was retired (ADR-050); this runs a clean `npm ci`
// so dependency hooks run as npm defines them.
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

function npm(parameters, project) {
  const result = spawnSync("npm", [...parameters, "--prefix", project], { stdio: "inherit" });
  if (result.error || result.status !== 0) throw new Error("npm installation failed");
}

export function installProject(project, { runNpm = npm } = {}) {
  runNpm(["ci"], project);
  return { project };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== "--project")) throw new Error("Usage: install.mjs [--project directory]");
    const project = resolve(args[1] ?? process.cwd());
    installProject(project);
    console.log(JSON.stringify({ installedNpmProject: project }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
