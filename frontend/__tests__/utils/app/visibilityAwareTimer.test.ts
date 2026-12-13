import { createVisibilityAwareInterval } from '@/utils/app/visibilityAwareTimer';

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps mobile maintenance paused from a hidden start through resume, then runs one interval', () => {
  vi.useFakeTimers();
  vi.stubGlobal('innerWidth', 390);
  const visibility = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockReturnValue('hidden');
  const tick = vi.fn();
  const timer = createVisibilityAwareInterval(tick, {
    interval: 1000,
    pauseWhenHidden: true,
  });
  try {
    vi.advanceTimersByTime(5000);
    expect(tick).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(1999);
    expect(tick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(tick).toHaveBeenCalledOnce();
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('freeze'));
    document.dispatchEvent(new Event('resume'));
    vi.advanceTimersByTime(5000);
    expect(tick).toHaveBeenCalledOnce();
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(2000);
    expect(tick).toHaveBeenCalledTimes(2);
  } finally {
    timer.stop();
  }
  vi.advanceTimersByTime(5000);
  expect(tick).toHaveBeenCalledTimes(2);
});

it('catches up once after a freeze and never restarts a stopped timer', () => {
  vi.useFakeTimers();
  vi.stubGlobal('innerWidth', 1200);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const tick = vi.fn();
  const timer = createVisibilityAwareInterval(tick, {
    interval: 1000,
    runImmediatelyOnVisible: true,
  });
  try {
    document.dispatchEvent(new Event('freeze'));
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(3000);
    expect(tick).not.toHaveBeenCalled();
    document.dispatchEvent(new Event('resume'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(tick).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    expect(tick).toHaveBeenCalledTimes(2);
  } finally {
    timer.stop();
  }
  document.dispatchEvent(new Event('freeze'));
  document.dispatchEvent(new Event('resume'));
  vi.advanceTimersByTime(3000);
  expect(tick).toHaveBeenCalledTimes(2);
});
