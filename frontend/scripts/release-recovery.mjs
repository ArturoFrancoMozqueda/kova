import { spawn } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL, URL } from "node:url";
import path from "node:path";
import { verifyDeployment, verifyPublicDeployment } from "./verify-deployment.mjs";
import { cloudflareProvider, validateCloudflareVersion } from "./cloudflare-provider.mjs";
import { cloudflareBackendProvider, validateBackendVersions } from "./cloudflare-backend-provider.mjs";
import { validateNativeContainerSnapshot } from "./cloudflare-container-provider.mjs";
import { validateNativeSlots } from "./native-blue-green-provider.mjs";
import { annotateCloudflareFailure, isCloudflareCli, runCloudflareWithRetry,
  STDERR_TAIL_BYTES } from "./cloudflare-cli-retry.mjs";

const RECOVERY_PHASES = new Set(["candidate", "promotion", "acceptance"]);
const FULL_SHA = /^[0-9a-f]{40}$/i;

function requireArg(name) {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`--${name} is required`);
  return value;
}

function optionalArg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function requireHttpsUrl(value, label) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be an absolute URL`);
  }
  if (parsed.protocol !== "https:") throw new Error(`${label} must use https`);
  return parsed.href.replace(/\/$/, "");
}

export function productionHostname(value) {
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port
      || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("frontend URL must be an https origin for production alias assignment");
  }
  return parsed.hostname;
}

export function validateRollbackArtifact(input) {
  if (!input || typeof input !== "object") throw new Error("rollback artifact is required");
  const releaseSha = String(input.releaseSha ?? "");
  if (!FULL_SHA.test(releaseSha)) throw new Error("rollback artifact has no valid release SHA");
  const frontendSha = input.frontendSha === undefined ? releaseSha : input.frontendSha;
  if (!FULL_SHA.test(frontendSha)) throw new Error("rollback artifact has no valid frontend SHA");
  const nativeSlots = input.cloudflareNativeSlots === undefined ? undefined
    : validateNativeSlots(input.cloudflareNativeSlots);
  if (nativeSlots && (nativeSlots.activeReleaseSha !== releaseSha || !input.cloudflareNativeContainer)) {
    throw new Error("Native slot capture does not match the rollback API identity");
  }
  if (input.cloudflareBackendVersions === undefined) {
    throw new Error("rollback artifact requires Cloudflare backend versions; legacy provider retired");
  }
  productionHostname(String(input.frontendUrl ?? ""));
  return {
    ...(nativeSlots === undefined ? {} : {
      cloudflareNativeSlots: nativeSlots,
    }),
    ...(input.cloudflareNativeContainer !== undefined
      ? { cloudflareNativeContainer: validateNativeContainerSnapshot(input.cloudflareNativeContainer) } : {}),
    ...(input.cloudflareBackendVersions !== undefined
      ? { cloudflareBackendVersions: validateBackendVersions(input.cloudflareBackendVersions) } : {}),
    ...(input.cloudflareVersion !== undefined
      ? { cloudflareVersion: validateCloudflareVersion(input.cloudflareVersion) } : {}),
    releaseSha,
    ...(input.frontendSha === undefined ? {} : { frontendSha }),
    vercelDeployment: requireHttpsUrl(
      String(input.vercelDeployment ?? ""),
      "rollback Vercel deployment",
    ),
    frontendUrl: requireHttpsUrl(String(input.frontendUrl ?? ""), "frontend URL"),
    backendUrl: requireHttpsUrl(String(input.backendUrl ?? ""), "backend URL"),
  };
}

export async function recoverRelease({ phase, artifact: rawArtifact, provider, verify = verifyDeployment, failedSha,
  backendChanged = true }) {
  if (!RECOVERY_PHASES.has(phase)) throw new Error(`unknown release phase: ${phase}`);
  // Validate every target before the first mutation. A partial/empty capture
  // must stop recovery and keep the incident visible rather than guessing.
  const artifact = validateRollbackArtifact(rawArtifact);
  if (typeof backendChanged !== "boolean") throw new Error("Invalid backend recovery mutation state");
  const previousFrontendSha = artifact.frontendSha ?? artifact.releaseSha;
  if (provider.requiresNativeContainer && !artifact.cloudflareNativeContainer) {
    throw new Error("Resident recovery requires the captured Container image or explicit absence");
  }
  if (failedSha !== undefined && !FULL_SHA.test(failedSha)) {
    throw new Error("Cloudflare backend recovery requires a complete failed release SHA");
  }
  if (provider.requiresCloudflareBackend && !artifact.cloudflareBackendVersions) {
    throw new Error("Cloudflare backend recovery requires captured rollback versions");
  }
  if (artifact.cloudflareBackendVersions && typeof provider.restoreCloudflareBackend !== "function") {
    throw new Error("Cloudflare backend recovery requires its configured provider");
  }
  if (artifact.cloudflareBackendVersions && typeof provider.waitForPublicBackend !== "function") {
    throw new Error("Cloudflare backend recovery requires readiness verification");
  }
  if (artifact.cloudflareVersion && typeof provider.waitForPublicFrontend !== "function") {
    throw new Error("Cloudflare frontend recovery requires readiness verification");
  }
  const restored = [];
  const frontendRestore = phase === "promotion" || phase === "acceptance";
  let fallbackError;

  try {
    // Restore the public frontend first. The newly deployed backend must remain
    // backward compatible during this short interval.
    if (frontendRestore && artifact.cloudflareVersion) {
      await provider.restoreCloudflare(artifact.cloudflareVersion);
      restored.push("cloudflare");
    } else if (frontendRestore) {
      await provider.restoreVercel(artifact.vercelDeployment, artifact.frontendUrl);
      restored.push("vercel");
    }
    if (backendChanged) {
      await provider.restoreCloudflareBackend(artifact.cloudflareBackendVersions, artifact.cloudflareNativeContainer,
        ...(artifact.cloudflareNativeSlots === undefined ? [] : [artifact.cloudflareNativeSlots]));
      restored.push("cloudflare-backend");
    }
    if (restored.includes("cloudflare")) {
      // Cloudflare serves the site, so Vercel is only the fallback. Repoint
      // its production domain without `vercel rollback`: Hobby allows one
      // rollback step, and on 2026-11-30 a second recovery of the same release
      // was refused (402) before the API could be restored. A fallback failure
      // is reported after the public release is restored and verified.
      try {
        await provider.restoreVercel(artifact.vercelDeployment, artifact.frontendUrl, { domainOnly: true });
        restored.push("vercel");
      } catch (error) {
        fallbackError = error;
      }
    }
    if (restored.includes("cloudflare")) {
      await provider.waitForPublicFrontend({ frontendUrl: artifact.frontendUrl,
        sha: previousFrontendSha, previousSha: failedSha ?? previousFrontendSha });
    }
    if (artifact.cloudflareBackendVersions) {
      await provider.waitForPublicBackend({ frontendUrl: artifact.frontendUrl,
        backendUrl: artifact.backendUrl, sha: artifact.releaseSha,
        previousSha: backendChanged ? failedSha ?? artifact.releaseSha : artifact.releaseSha,
        ...(artifact.cloudflareNativeContainer ? {
          nativeRuntime: artifact.cloudflareNativeContainer.applicationId !== null,
        } : {}) });
    }
    const publicInput = { frontendUrl: artifact.frontendUrl,
      backendUrl: artifact.backendUrl, sha: artifact.releaseSha,
      ...(previousFrontendSha === artifact.releaseSha ? {} : { frontendSha: previousFrontendSha }) };
    const verification = artifact.cloudflareVersion
      ? await verifyPublicDeployment({ ...publicInput,
        previousSha: failedSha ?? artifact.releaseSha,
        previousFrontendSha: failedSha ?? previousFrontendSha, verify })
      : await verify(publicInput);
    if (fallbackError) {
      const reason = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      throw new Error(`public release restored and verified; Vercel fallback domain not restored: ${reason}`);
    }
    return { phase, restored, releaseSha: artifact.releaseSha, verification };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `RECOVERY_BLOCKED (${phase}; restored=${restored.join(",") || "none"}): ${message}`,
    );
  }
}

export function resolveNpxCommand({
  platform = process.platform,
  execPath = process.execPath,
  fileExists = fs.existsSync,
} = {}) {
  if (platform !== "win32") return { command: "npx", prefixArgs: [] };

  // Windows cannot spawn the npx.cmd shim with shell:false on current Node
  // releases (EINVAL). Invoke npm's JavaScript entry point with Node instead,
  // preserving argument boundaries without passing provider tokens to a shell.
  const cliPath = path.resolve(path.dirname(execPath), "node_modules", "npm", "bin", "npx-cli.js");
  if (!fileExists(cliPath)) {
    throw new Error(`npx CLI was not found next to Node: ${cliPath}`);
  }
  return { command: execPath, prefixArgs: [cliPath] };
}

function runProviderCommandOnce(command, args, { label, capture, cloudflare, spawnOptions }) {
  return new Promise((resolve, reject) => {
    let output = "";
    let stderrTail = "";
    // Cloudflare stderr is still streamed to the job log unchanged; a bounded
    // in-memory tail is kept only to classify transient API failures.
    const stdio = cloudflare ? [capture ? "ignore" : "inherit", capture ? "pipe" : "inherit", "pipe"]
      : capture ? ["ignore", "pipe", "inherit"] : "inherit";
    const child = spawn(command, args, { stdio, shell: false, ...spawnOptions });
    if (capture) child.stdout.on("data", (chunk) => { output += chunk; });
    if (cloudflare) {
      child.stderr.on("data", (chunk) => {
        process.stderr.write(chunk);
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
      });
    }
    child.once("error", (error) =>
      reject(new Error(`${label} could not start: ${error.code ?? error.message}`)),
    );
    child.once("close", (code) => {
      if (code === 0) resolve(output.trim());
      else {
        const error = new Error(`${label} exited with code ${code ?? "unknown"}`);
        reject(cloudflare ? annotateCloudflareFailure(error, stderrTail) : error);
      }
    });
  });
}

export function runProviderCommand(command, args, options = {}) {
  const { label = command, capture = false, retry = {}, ...spawnOptions } = options;
  const cloudflare = isCloudflareCli(args);
  const once = () => runProviderCommandOnce(command, args, { label, capture, cloudflare, spawnOptions });
  return cloudflare ? runCloudflareWithRetry(once, args.slice(1), { label, ...retry }) : once();
}

export function cliProvider({ globalConfig, run = runProviderCommand, env = process.env,
  backend: suppliedBackend } = {}) {
  if (!env.VERCEL_TOKEN) throw new Error("VERCEL_TOKEN is required for recovery");
  const npx = resolveNpxCommand();
  const cloudflare = cloudflareProvider({ run, env });
  const backend = suppliedBackend ?? cloudflareBackendProvider({ run, env });
  if (!backend) throw new Error("Cloudflare backend is required; the retired provider cannot be used");
  return {
    requiresCloudflareBackend: Boolean(backend),
    requiresNativeContainer: Boolean(backend?.requiresNativeContainer),
    ...(backend ? { restoreCloudflareBackend: backend.restore,
      waitForPublicBackend: backend.waitForPublicBackend } : {}),
    ...(cloudflare ? { restoreCloudflare: cloudflare.restore,
      waitForPublicFrontend: cloudflare.waitForPublicFrontend } : {}),
    // `domainOnly` repoints the production domain without `vercel rollback`,
    // which Vercel Hobby limits to the immediately previous deployment.
    async restoreVercel(deployment, frontendUrl, { domainOnly = false } = {}) {
      const hostname = productionHostname(frontendUrl);
      const authArgs = globalConfig ? ["--global-config", globalConfig]
        : ["--token", env.VERCEL_TOKEN];
      if (!domainOnly) await run(
        npx.command,
        [
          ...npx.prefixArgs,
          "--yes",
          "vercel@59.0.0",
          "rollback",
          deployment,
          "--yes",
          ...authArgs,
        ],
        { label: "Vercel restore", env },
      );
      // Custom domains are intentionally not auto-assigned to candidates.
      // Rollback must explicitly restore the same public domain as promotion.
      return run(npx.command, [...npx.prefixArgs, "--yes", "vercel@59.0.0",
        "alias", "set", deployment, hostname, ...authArgs],
      { label: "Vercel production domain restore", env });
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const artifact = JSON.parse(fs.readFileSync(requireArg("artifact"), "utf8"));
  const result = await recoverRelease({
    phase: requireArg("phase"),
    failedSha: optionalArg("failed-sha"),
    artifact,
    provider: cliProvider(),
  });
  console.log(JSON.stringify(result));
}
