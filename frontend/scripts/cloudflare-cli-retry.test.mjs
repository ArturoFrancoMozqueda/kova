import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  classifyCloudflareFailure, cloudflareCommandKind, CLOUDFLARE_RETRY, isCloudflareCli,
  retryableFor, runCloudflareWithRetry,
} from "./cloudflare-cli-retry.mjs";
import { runProviderCommand } from "./release-recovery.mjs";

// Verbatim from release 46490679620 (account already masked by Actions).
const THROTTLE = "┌ APIError\n│ [971] Please wait and consider throttling your request speed\n"
  + "│ 429 Too Many Requests · HTTP /accounts/***/workers/scripts/kova-frontend/deployments\n└\n";
const SERVER = "┌ APIError\n│ [10500] Internal authentication error: internal server error\n"
  + "│ 500 Internal Server Error · HTTP /accounts/***/workers/scripts/kova-api-green/deployments\n└\n";

test("observed Cloudflare API failures are classified into fixed transient classes", () => {
  assert.equal(classifyCloudflareFailure(THROTTLE), "throttle");
  assert.equal(classifyCloudflareFailure(SERVER), "server");
  for (const status of ["502 Bad Gateway", "503 Service Unavailable", "504 Gateway Timeout"]) {
    assert.equal(classifyCloudflareFailure(`┌ APIError\n│ [10013] x\n│ ${status} · HTTP /x\n└`), "server");
  }
  for (const code of ["ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET", "EAI_AGAIN"]) {
    assert.equal(classifyCloudflareFailure(`TypeError: fetch failed\n  [cause]: ${code}`), "network");
  }
  for (const permanent of [
    "┌ APIError\n│ [10000] Authentication error\n│ 403 Forbidden · HTTP /accounts/***/workers\n└",
    "┌ APIError\n│ [10007] This Worker does not exist\n│ 404 Not Found · HTTP /x\n└",
    "Error: Invalid Container application ID", "", undefined,
  ]) assert.equal(classifyCloudflareFailure(permanent), undefined);
});

test("only list/get inspections and dry runs are reads; every other command is a mutation", () => {
  for (const args of [["workers", "deployments", "list", "--script-name", "kova-frontend"],
    ["workers", "versions", "get", "v", "--worker-id", "kova-backend"], ["workers", "list", "--page", "1"],
    ["workers", "secrets", "list", "--script-name", "kova-backend"],
    ["containers", "applications", "list", "--name", "x"], ["containers", "applications", "get", "id"],
    ["deploy", "--prebuilt", "--worker", "kova-api-green", "--dry-run"]]) {
    assert.equal(cloudflareCommandKind(args), "read", args.join(" "));
  }
  for (const args of [["deploy", "--prebuilt", "--worker", "kova-api-green"], ["deploy", "--prebuilt"],
    ["workers", "deployments", "create", "--script-name", "kova-frontend", "--versions", "[]"],
    ["workers", "secrets", "update", "WHATSAPP_SIGNUP_ENABLED", "--text", "false"],
    ["containers", "applications", "delete", "id", "--force"],
    ["containers", "applications", "rollouts", "create", "id", "--body", "{}"], ["unknown"]]) {
    assert.equal(cloudflareCommandKind(args), "mutation", args.join(" "));
  }
  assert.equal(retryableFor("mutation", "throttle"), true);
  assert.equal(retryableFor("mutation", "server"), false);
  assert.equal(retryableFor("mutation", "network"), false);
  assert.equal(retryableFor("read", "server"), true);
  assert.equal(retryableFor("read", undefined), false);
  assert.equal(isCloudflareCli(["/w/deploy/cloudflare/node_modules/cf/bin/cf", "deploy"]), true);
  assert.equal(isCloudflareCli(["/w/deploy/cloudflare/build.mjs"]), false);
  assert.equal(isCloudflareCli(["--yes", "vercel@59.0.0", "rollback"]), false);
});

function failing(failure, extra = {}) {
  return Object.assign(new Error("Cloudflare exited with code 1"), { cloudflareFailure: failure, ...extra });
}

function scripted(outcomes) {
  let clock = 0;
  const waits = [], logs = [];
  let calls = 0;
  const runOnce = async () => {
    const outcome = outcomes[Math.min(calls++, outcomes.length - 1)];
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  const options = { now: () => clock, random: () => 1, wait: async ms => { waits.push(ms); clock += ms; },
    log: line => logs.push(JSON.parse(line)) };
  return { runOnce, options, waits, logs, get calls() { return calls; } };
}

const READ = ["workers", "deployments", "list", "--script-name", "kova-frontend"];
const MUTATION = ["workers", "deployments", "create", "--script-name", "kova-frontend"];

test("a read retries throttling and server errors with growing backoff and returns the same command's result", async () => {
  const fake = scripted([failing("throttle"), failing("server"), failing("network"), "{\"ok\":true}"]);
  assert.equal(await runCloudflareWithRetry(fake.runOnce, READ, fake.options), "{\"ok\":true}");
  assert.equal(fake.calls, 4);
  assert.deepEqual(fake.waits, [3000, 6000, 12000]);
  assert.deepEqual(fake.logs.map(entry => Object.keys(entry).sort()),
    Array(3).fill(["attempt", "delay_ms", "event", "failure", "kind", "label"]));
  assert.deepEqual(fake.logs.map(entry => entry.failure), ["throttle", "server", "network"]);
});

test("jitter keeps each delay between half and all of the exponential step", async () => {
  const fake = scripted([failing("server"), failing("server"), "ok"]);
  await runCloudflareWithRetry(fake.runOnce, READ, { ...fake.options, random: () => 0 });
  assert.deepEqual(fake.waits, [1500, 3000]);
});

test("a persistently failing read stops after the attempt ceiling with a fixed message", async () => {
  const fake = scripted([failing("server")]);
  await assert.rejects(runCloudflareWithRetry(fake.runOnce, READ, fake.options),
    /^Error: Cloudflare exited with code 1 after 5 attempts$/);
  assert.equal(fake.calls, CLOUDFLARE_RETRY.maxAttempts);
});

test("the total retry budget is bounded even with a reported retry delay", async () => {
  const fake = scripted([failing("throttle", { cloudflareRetryAfterMs: 29_000 })]);
  await assert.rejects(runCloudflareWithRetry(fake.runOnce, READ, fake.options), /after \d attempts$/);
  assert.ok(fake.waits.reduce((sum, ms) => sum + ms, 0) < CLOUDFLARE_RETRY.budgetMs);
  assert.ok(fake.waits.every(ms => ms >= 29_000));
});

test("a mutation retries only a rejected throttle, never a server or network failure", async () => {
  const throttled = scripted([failing("throttle"), ""]);
  assert.equal(await runCloudflareWithRetry(throttled.runOnce, MUTATION, throttled.options), "");
  assert.equal(throttled.calls, 2);
  for (const failure of ["server", "network"]) {
    const fake = scripted([failing(failure), ""]);
    await assert.rejects(runCloudflareWithRetry(fake.runOnce, MUTATION, fake.options),
      /^Error: Cloudflare exited with code 1$/);
    assert.equal(fake.calls, 1);
    assert.deepEqual(fake.waits, []);
  }
});

test("permanent failures and failures to start are never retried", async () => {
  for (const error of [failing(undefined), new Error("Cloudflare could not start: ENOENT")]) {
    const fake = scripted([error, "ok"]);
    await assert.rejects(runCloudflareWithRetry(fake.runOnce, READ, fake.options));
    assert.equal(fake.calls, 1);
  }
});

function fakeCli(t, steps) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kova-cf-retry-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const cli = path.join(directory, "node_modules", "cf", "bin", "cf");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  const counter = path.join(directory, "count");
  fs.writeFileSync(path.join(directory, "steps.json"), JSON.stringify(steps));
  fs.writeFileSync(cli, `
const fs = require("node:fs"), path = require("node:path");
const directory = ${JSON.stringify(directory)};
const count = fs.existsSync(path.join(directory, "count")) ? Number(fs.readFileSync(path.join(directory, "count"), "utf8")) : 0;
fs.writeFileSync(path.join(directory, "count"), String(count + 1));
const steps = JSON.parse(fs.readFileSync(path.join(directory, "steps.json"), "utf8"));
const step = steps[Math.min(count, steps.length - 1)];
if (step.stderr) process.stderr.write(step.stderr);
if (step.stdout) process.stdout.write(step.stdout);
process.exitCode = step.code;
`);
  return { cli: cli, calls: () => Number(fs.readFileSync(counter, "utf8")) };
}

test("the release runner tees cf stderr, retries attempt 1's throttled capture and returns the clean result", async t => {
  const written = [];
  t.mock.method(process.stderr, "write", chunk => { written.push(String(chunk)); return true; });
  const cf = fakeCli(t, [{ stderr: THROTTLE, code: 1 },
    { stdout: '{"deployments":[{"versions":[{"version_id":"v","percentage":100}]}]}\n', code: 0 }]);
  const logs = [];
  const output = await runProviderCommand(process.execPath, [cf.cli, ...READ],
    { capture: true, label: "Cloudflare", retry: { wait: async () => {}, log: line => logs.push(line) } });
  assert.equal(JSON.parse(output).deployments[0].versions[0].version_id, "v");
  assert.equal(cf.calls(), 2);
  assert.ok(written.join("").includes("[971] Please wait"), "stderr must still reach the job log");
  assert.equal(logs.length, 1);
  assert.equal(JSON.parse(logs[0]).failure, "throttle");
});

test("the release runner retries attempt 2's internal error on a read but not on a mutation", async t => {
  t.mock.method(process.stderr, "write", () => true);
  const read = fakeCli(t, [{ stderr: SERVER, code: 1 }, { stdout: "[]", code: 0 }]);
  assert.equal(await runProviderCommand(process.execPath, [read.cli, "workers", "list", "--page", "1"],
    { capture: true, label: "Cloudflare", retry: { wait: async () => {}, log: () => {} } }), "[]");
  assert.equal(read.calls(), 2);
  const write = fakeCli(t, [{ stderr: SERVER, code: 1 }, { code: 0 }]);
  await assert.rejects(runProviderCommand(process.execPath, [write.cli, ...MUTATION],
    { label: "Cloudflare", retry: { wait: async () => assert.fail("a server error on a mutation must not retry"),
      log: () => {} } }), error => {
    assert.equal(error.message, "Cloudflare exited with code 1 (cloudflare=server)");
    assert.doesNotMatch(error.message, /accounts|10500|Internal/);
    return true;
  });
  assert.equal(write.calls(), 1);
});

test("non-Cloudflare commands keep a single attempt and inherited stderr", async t => {
  const cf = fakeCli(t, [{ code: 1 }, { code: 0 }]);
  const other = path.join(path.dirname(cf.cli), "..", "..", "..", "build.cjs");
  fs.copyFileSync(cf.cli, other);
  await assert.rejects(runProviderCommand(process.execPath, [other], { label: "Build" }),
    /^Error: Build exited with code 1$/);
  assert.equal(cf.calls(), 1);
});
