import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useVideoProgress } from '@/hooks/useVideoProgress';

// ── Mocks ──────────────────────────────────────────────────────────────────────

vi.mock('@/lib/api', () => ({
  default: {
    post: vi.fn().mockResolvedValue({ data: {} }),
  },
}));

vi.mock('@/store/progress.store', () => ({
  useProgressStore: vi.fn((selector: (s: { markLesson: () => void }) => unknown) =>
    selector({ markLesson: vi.fn() }),
  ),
}));

import api from '@/lib/api';

// ── Helpers ────────────────────────────────────────────────────────────────────

const DURATION = 3600; // 1-hour video in seconds

/** Advance both the wall-clock and all pending timers by ms. */
function advanceTime(ms: number) {
  vi.advanceTimersByTime(ms);
}

// ── Tests ──────────────────────────────────────────────────────────────────────

describe('useVideoProgress', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('makes at most 1 API call for 20 rapid timeupdate events within the debounce window', async () => {
    const { result } = renderHook(() =>
      useVideoProgress({ courseId: 'c1', lessonId: 'l1' }),
    );

    // Fire 20 rapid timeupdate events within the 10-second window
    act(() => {
      for (let i = 1; i <= 20; i++) {
        result.current.handleTimeUpdate(i * 10, DURATION);
      }
    });

    // Advance time to just under the debounce interval — no flush yet
    act(() => advanceTime(9_999));
    expect(api.post).not.toHaveBeenCalled();

    // Cross the 10-second boundary — the interval fires exactly once
    await act(async () => {
      advanceTime(1);
      // Flush micro-task queue so the async sendProgress resolves
      await Promise.resolve();
    });

    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/v1/progress', {
      courseId: 'c1',
      lessonId: 'l1',
      progressPct: expect.any(Number),
    });
  });

  it('flushes immediately on pause without waiting for the interval', async () => {
    const { result } = renderHook(() =>
      useVideoProgress({ courseId: 'c1', lessonId: 'l1' }),
    );

    act(() => {
      result.current.handleTimeUpdate(30, DURATION);
    });

    // Pause before the 10-second interval elapses
    await act(async () => {
      result.current.handlePause(30, DURATION);
      await Promise.resolve();
    });

    expect(api.post).toHaveBeenCalledTimes(1);
  });

  it('flushes immediately on video end and sends 100%', async () => {
    const onComplete = vi.fn();
    const { result } = renderHook(() =>
      useVideoProgress({ courseId: 'c1', lessonId: 'l1', onComplete }),
    );

    act(() => {
      result.current.handleTimeUpdate(100, DURATION);
    });

    await act(async () => {
      result.current.handleEnded();
      await Promise.resolve();
    });

    expect(api.post).toHaveBeenCalledWith('/v1/progress', {
      courseId: 'c1',
      lessonId: 'l1',
      progressPct: 100,
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('uses sendBeacon on beforeunload when there is pending progress', () => {
    const sendBeacon = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', {
      value: sendBeacon,
      configurable: true,
    });

    const { result } = renderHook(() =>
      useVideoProgress({ courseId: 'c1', lessonId: 'l1' }),
    );

    act(() => {
      result.current.handleTimeUpdate(60, DURATION);
    });

    // Trigger the beforeunload event
    act(() => {
      window.dispatchEvent(new Event('beforeunload'));
    });

    expect(sendBeacon).toHaveBeenCalledTimes(1);
    const [url, blob] = sendBeacon.mock.calls[0] as [string, Blob];
    expect(url).toContain('/v1/progress');
    expect(blob).toBeInstanceOf(Blob);
  });

  it('does not send sendBeacon on beforeunload when nothing is pending', () => {
    const sendBeacon = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', {
      value: sendBeacon,
      configurable: true,
    });

    renderHook(() =>
      useVideoProgress({ courseId: 'c1', lessonId: 'l1' }),
    );

    act(() => {
      window.dispatchEvent(new Event('beforeunload'));
    });

    expect(sendBeacon).not.toHaveBeenCalled();
  });

  it('does not make a second API call after the interval when pending was flushed on pause', async () => {
    const { result } = renderHook(() =>
      useVideoProgress({ courseId: 'c1', lessonId: 'l1' }),
    );

    act(() => {
      result.current.handleTimeUpdate(30, DURATION);
    });

    // Flush on pause
    await act(async () => {
      result.current.handlePause(30, DURATION);
      await Promise.resolve();
    });

    expect(api.post).toHaveBeenCalledTimes(1);

    // Advance past the interval — should not duplicate
    await act(async () => {
      advanceTime(10_000);
      await Promise.resolve();
    });

    expect(api.post).toHaveBeenCalledTimes(1);
  });
});
