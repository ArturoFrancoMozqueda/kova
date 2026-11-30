#!/usr/bin/env python3
"""Read-only resident API acceptance: contracts, identity and warm latency.

No account creation, sign-in, emails or business writes. Never log response
bodies, cookies, credentials or arbitrary server headers.
"""

import argparse
import concurrent.futures
import json
import re
import statistics
import time
import urllib.error
import urllib.request
import uuid


class PreviousResidentProcess(RuntimeError):
    """Only the exact captured previous process is still serving during propagation."""


# A process handoff is accepted only after the target process has answered
# continuously for a stability window. One clean sweep is not proof: on
# 2026-11-30 the previous gateway still answered about 30 seconds after a clean
# sweep had been accepted. Any sighting of the exact captured previous process
# restarts the window; foreign identities, errors and slow contracts still fail.
HANDOFF_BUDGET_SECONDS = 300
HANDOFF_STABLE_SECONDS = 45
HANDOFF_STABLE_SWEEPS = 4
HANDOFF_MAX_SWEEPS = 150
HANDOFF_PAUSE_SECONDS = 3


def _observe_all(pool, sample, items):
    """Settle every probe. Any foreign/error result wins over the known previous."""
    futures = [pool.submit(sample, *item) for item in items]
    concurrent.futures.wait(futures)
    failures = [future.exception() for future in futures if future.exception() is not None]
    for error in failures:
        if not isinstance(error, PreviousResidentProcess):
            raise error
    if failures:
        raise failures[0]
    return [future.result() for future in futures]


def observe(base, path, expected, *, sha=None, method="GET", expected_process_id=None,
            previous_process_id=None, previous_sha=None, deadline=None):
    request = urllib.request.Request(base.rstrip("/") + path, headers={
        "User-Agent": "Mozilla/5.0 KovaResidentAcceptance/1.0",
        "Cache-Control": "no-cache",
        "X-Kova-Resident-Diagnostic": "1",
        "Cookie": "access_token=synthetic-invalid-resident-probe",
        "Content-Type": "application/json",
    }, data=b"{}" if method == "POST" else None, method=method)
    start = time.monotonic()
    timeout = 15 if deadline is None else min(15, deadline - start)
    if timeout <= 0:
        raise RuntimeError("Resident publication convergence deadline exceeded")
    safe_method = method if method in {"GET", "POST"} else "UNKNOWN"
    endpoint = {
        ("GET", "/health"): "health",
        ("GET", "/api/health"): "health",
        ("GET", "/health/db"): "health_db",
        ("GET", "/api/health/db"): "health_db",
        ("GET", "/api/v1/auth/session"): "auth_session",
        ("GET", "/api/v1/catalog/products"): "catalog_products",
        ("GET", "/api/v1/reports/dashboard"): "reports_dashboard",
        ("GET", "/api/v1/purchasing/orders"): "purchasing_orders",
        ("POST", "/api/v1/auth/login"): "auth_login_validation",
    }.get((method, path), "unknown")
    try:
        try:
            response = urllib.request.urlopen(request, timeout=timeout)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            if response.status != expected:
                raise RuntimeError(
                    f"Resident contract failed: endpoint={endpoint} method={safe_method} HTTP {response.status}"
                ) from None
            if response.headers.get("X-Kova-Runtime") != "native-resident":
                raise RuntimeError("Resident runtime marker missing")
            identity = response.headers.get("X-Kova-Process-Id", "")
            try:
                uuid.UUID(identity)
            except ValueError:
                raise RuntimeError("Resident process identity missing") from None
            health = json.load(response) if sha and path.endswith("health") else None
            if (path == "/api/v1/auth/session"
                    and json.load(response).get("authenticated") is not False):
                raise RuntimeError("Anonymous session contract failed")
            if expected_process_id and identity != expected_process_id:
                if identity != previous_process_id:
                    raise RuntimeError("Unexpected resident process identity")
                if health is not None and (
                    health.get("status") != "ok" or health.get("release_sha") != previous_sha
                    or response.headers.get("X-Kova-Boot-Controller-Sha") != previous_sha
                    or response.headers.get("X-Kova-Controller-Sha") != previous_sha
                ):
                    raise RuntimeError("Resident previous release identity mismatch")
                if method != "GET":
                    raise RuntimeError("Resident validation probe reached the previous process")
                raise PreviousResidentProcess(
                    "Captured previous resident process still propagating"
                )
            if health is not None:
                if health.get("status") != "ok" or health.get("release_sha") != sha:
                    raise RuntimeError("Resident release identity mismatch")
            return identity, (time.monotonic() - start) * 1000
    except (TimeoutError, urllib.error.URLError) as error:
        category = "timeout" if (
            isinstance(error, TimeoutError)
            or isinstance(getattr(error, "reason", None), TimeoutError)
        ) else "url_transport"
        elapsed = max(0, round((time.monotonic() - start) * 1000))
        raise RuntimeError(
            f"Resident transport failed: endpoint={endpoint} method={safe_method} "
            f"elapsed_ms={elapsed} category={category}"
        ) from None


def _verify_once(base, *, sha=None, prefix="", idle_seconds=0, max_ms=3000,
                 check_private_bindings=False, expected_process_id=None,
                 previous_process_id=None, previous_sha=None, deadline=None):
    paths = [(prefix + "/health", 200), (prefix + "/health/db", 200),
             ("/api/v1/auth/session", 200), ("/api/v1/catalog/products", 401),
             ("/api/v1/reports/dashboard", 401), ("/api/v1/purchasing/orders", 401)]
    # Initial readiness is checked before the latency sample. Publication may
    # start a new process; this test measures reuse of that ready process.
    def sample(path, expected, **kwargs):
        return observe(base, path, expected, sha=sha, expected_process_id=expected_process_id,
                       previous_process_id=previous_process_id, previous_sha=previous_sha,
                       deadline=deadline, **kwargs)

    identity, _ = sample(paths[0][0], 200)
    if idle_seconds:
        # This standalone CI tool is bounded to one short inactivity interval.
        time.sleep(idle_seconds)
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        results = _observe_all(pool, sample, paths * 4)
    if any(value[0] != identity for value in results):
        raise RuntimeError("Resident process restarted during acceptance")
    if check_private_bindings:
        # Invalid request body cannot enter the login service or create an
        # account/session/email. A 422 proves the durable auth limiter allowed
        # validation; a broken private bridge would fail closed with 429.
        results.append(sample("/api/v1/auth/login", 422, method="POST"))
    if any(value[0] != identity for value in results):
        raise RuntimeError("Resident process restarted during acceptance")
    times = [value[1] for value in results]
    if max(times) >= max_ms:
        raise RuntimeError(
            f"Resident latency exceeded {max_ms}ms budget: "
            f"median={round(statistics.median(times))}ms max={round(max(times))}ms"
        )
    result = {"contracts": len(times), "same_process": True,
              "idle_seconds": idle_seconds, "median_ms": round(statistics.median(times)),
              "max_ms": round(max(times))}
    return result


def _stability_sweep(base, *, sha, prefix, expected_process_id, previous_process_id,
                     previous_sha, deadline):
    """Read-only identity sweep: health and database only, no latency budget or POST."""
    def sample(path, expected):
        return observe(base, path, expected, sha=sha, expected_process_id=expected_process_id,
                       previous_process_id=previous_process_id, previous_sha=previous_sha,
                       deadline=deadline)

    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        _observe_all(pool, sample, [(prefix + "/health", 200), (prefix + "/health/db", 200)] * 4)


def verify(base, *, sha=None, prefix="", idle_seconds=0, max_ms=3000,
           check_private_bindings=False, expected_process_id=None,
           previous_process_id=None, previous_sha=None):
    if expected_process_id is not None and (
        not re.fullmatch(r"[a-f0-9]{32}", expected_process_id)
        or not re.fullmatch(r"[a-f0-9]{40}", sha or "")
    ):
        raise RuntimeError("Resident convergence requires its captured target identity")
    contextual = previous_process_id is not None or previous_sha is not None
    if contextual and (
        expected_process_id is None
        or not re.fullmatch(r"[a-f0-9]{32}", previous_process_id or "")
        or expected_process_id == previous_process_id
        or not all(re.fullmatch(r"[a-f0-9]{40}", value or "") for value in (sha, previous_sha))
    ):
        raise RuntimeError("Resident convergence requires captured release and process identities")
    options = dict(sha=sha, prefix=prefix, idle_seconds=idle_seconds, max_ms=max_ms,
                   check_private_bindings=check_private_bindings,
                   expected_process_id=expected_process_id,
                   previous_process_id=previous_process_id, previous_sha=previous_sha)
    if not contextual:
        result = _verify_once(base, **options)
        print(json.dumps(result), flush=True)
        return result
    deadline = time.monotonic() + HANDOFF_BUDGET_SECONDS
    stable_since = None
    stable_sweeps = 0
    last_previous = False
    for _ in range(HANDOFF_MAX_SWEEPS):
        started = time.monotonic()
        if started >= deadline:
            break
        final = (stable_since is not None and stable_sweeps >= HANDOFF_STABLE_SWEEPS
                 and started - stable_since >= HANDOFF_STABLE_SECONDS)
        try:
            if final:
                # The complete contract, latency budget and the single invalid
                # login POST run only once the target process has held.
                result = _verify_once(base, deadline=deadline, **options)
                if time.monotonic() >= deadline:
                    raise RuntimeError("Resident publication convergence deadline exceeded")
                result.update(stable_sweeps=stable_sweeps,
                              stable_seconds=round(started - stable_since))
                print(json.dumps(result), flush=True)
                return result
            _stability_sweep(base, sha=sha, prefix=prefix,
                             expected_process_id=expected_process_id,
                             previous_process_id=previous_process_id,
                             previous_sha=previous_sha, deadline=deadline)
            if stable_since is None:
                stable_since = started
            stable_sweeps += 1
            last_previous = False
        except PreviousResidentProcess:
            # Restart the window; never accept a mixed sample or retry an
            # unknown process, application error or transport failure.
            print(json.dumps({"event": "resident_previous_process_propagating"}), flush=True)
            stable_since, stable_sweeps, last_previous = None, 0, True
        time.sleep(min(HANDOFF_PAUSE_SECONDS, max(0, deadline - time.monotonic())))
    if last_previous:
        raise RuntimeError("Captured previous resident process did not finish propagating")
    raise RuntimeError("Resident target process did not hold for the stability window")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True)
    parser.add_argument("--sha")
    parser.add_argument("--prefix", default="")
    parser.add_argument("--idle-seconds", type=int, default=0)
    parser.add_argument("--max-ms", type=int, default=3000)
    parser.add_argument("--check-private-bindings", action="store_true")
    parser.add_argument("--expected-process-id")
    parser.add_argument("--previous-process-id")
    parser.add_argument("--previous-sha")
    args = parser.parse_args()
    verify(args.base, sha=args.sha, prefix=args.prefix,
           idle_seconds=args.idle_seconds, max_ms=args.max_ms,
           check_private_bindings=args.check_private_bindings,
           expected_process_id=args.expected_process_id,
           previous_process_id=args.previous_process_id, previous_sha=args.previous_sha)
