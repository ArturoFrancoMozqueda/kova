// Bounded retry for the pinned `cf` CLI (1.0.0-beta.18). Its authenticated API
// client is built with retries disabled (maxRetries: 0), so one throttled or
// transient Cloudflare API response fails a whole release before production
// changes (release 46490679620: 971/429 on capture, 10500/500 on preparation).
//
// Only fixed classes leave this module: never stderr text, URLs, account IDs,
// command arguments or response bodies. Identity checks stay with the callers;
// a retry only repeats the identical command and never accepts another result.

export const CLOUDFLARE_RETRY = Object.freeze({
  maxAttempts: 5,
  budgetMs: 120_000,
  baseDelayMs: 3_000,
  maxDelayMs: 30_000,
});

// Bounded tail kept only in memory for classification; never persisted.
export const STDERR_TAIL_BYTES = 16_384;

export function isCloudflareCli(args) {
  return Array.isArray(args) && typeof args[0] === "string"
    && /(?:^|[\\/])node_modules[\\/]cf[\\/]bin[\\/]cf$/.test(args[0]);
}

/** `read` repeats safely on any transient failure; anything else is a mutation. */
export function cloudflareCommandKind(cliArgs) {
  if (cliArgs.includes("--dry-run")) return "read";
  const verbs = cliArgs.filter(value => !value.startsWith("-")).slice(0, 3);
  return verbs.some(verb => verb === "list" || verb === "get") ? "read" : "mutation";
}

/** Returns "throttle", "server", "network" or undefined (not transient). */
export function classifyCloudflareFailure(stderr) {
  const text = String(stderr ?? "");
  // Request rejected before any change: [971] or HTTP 429.
  if (/\[971\]/.test(text) || /(?:^|[\s│])429 Too Many Requests\b/m.test(text)) return "throttle";
  if (/\[10500\]/.test(text) || /(?:^|[\s│])5\d\d [A-Z][A-Za-z ]* · HTTP\b/m.test(text)
      || /internal server error/i.test(text)) return "server";
  if (/\b(?:ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT)\b/
    .test(text) || /\bfetch failed\b|\bsocket hang up\b/i.test(text)) return "network";
  return undefined;
}

/** A mutation that reached Cloudflare may have applied: retry only a throttle. */
export function retryableFor(kind, failure) {
  if (failure === "throttle") return true;
  return kind === "read" && (failure === "server" || failure === "network");
}

function reportedDelayMs(stderr) {
  const match = /retry[- ]after[:\s]+(\d{1,4})\b/i.exec(String(stderr ?? ""));
  return match ? Number(match[1]) * 1000 : 0;
}

export async function runCloudflareWithRetry(runOnce, cliArgs, { label = "Cloudflare",
  wait = ms => new Promise(resolve => globalThis.setTimeout(resolve, ms)),
  random = Math.random, now = Date.now,
  log = line => process.stderr.write(line + "\n"), policy = CLOUDFLARE_RETRY } = {}) {
  const kind = cloudflareCommandKind(cliArgs);
  const deadline = now() + policy.budgetMs;
  for (let attempt = 1; ; attempt++) {
    try {
      return await runOnce();
    } catch (error) {
      const failure = error?.cloudflareFailure;
      if (!retryableFor(kind, failure) || attempt >= policy.maxAttempts) {
        if (attempt > 1 && error instanceof Error) {
          error.message += ` after ${attempt} attempts`;
        }
        throw error;
      }
      const backoff = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
      // Jitter in [50%, 100%] spreads shared-runner retries apart.
      const delay = Math.max(Math.round(backoff * (0.5 + random() * 0.5)),
        Math.min(policy.maxDelayMs, error?.cloudflareRetryAfterMs ?? 0));
      if (now() + delay >= deadline) {
        if (error instanceof Error) error.message += ` after ${attempt} attempts`;
        throw error;
      }
      log(JSON.stringify({ event: "cloudflare_cli_retry", label, kind, failure,
        attempt, delay_ms: delay }));
      await wait(delay);
    }
  }
}

/** Attach only fixed classes to a failed command; the text itself is dropped. */
export function annotateCloudflareFailure(error, stderrTail) {
  const failure = classifyCloudflareFailure(stderrTail);
  if (failure) {
    error.cloudflareFailure = failure;
    error.message += ` (cloudflare=${failure})`;
    const retryAfter = reportedDelayMs(stderrTail);
    if (retryAfter) error.cloudflareRetryAfterMs = retryAfter;
  }
  return error;
}
