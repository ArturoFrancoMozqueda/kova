import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useIdleLock } from "./useIdleLock";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("locks after the idle minutes and restarts the count on any activity", () => {
  const onIdle = vi.fn();
  renderHook(() => useIdleLock(true, 15, onIdle));
  act(() => { vi.advanceTimersByTime(14 * 60_000); });
  act(() => { window.dispatchEvent(new Event("pointerdown")); });
  act(() => { vi.advanceTimersByTime(14 * 60_000); });
  expect(onIdle).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(onIdle).toHaveBeenCalledTimes(1);
});

it("does nothing on a device without the quick switch", () => {
  const onIdle = vi.fn();
  renderHook(() => useIdleLock(false, 15, onIdle));
  act(() => { vi.advanceTimersByTime(60 * 60_000); });
  expect(onIdle).not.toHaveBeenCalled();
});
