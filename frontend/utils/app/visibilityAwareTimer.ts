/**
 * Visibility-Aware Timer Utility
 *
 * Automatically pauses timers when the page is hidden (backgrounded on mobile)
 * and resumes them when visible again. This significantly reduces battery drain
 * for PWA users on mobile devices.
 */

type TimerCallback = () => void | Promise<void>;

interface TimerOptions {
  /** Interval in milliseconds when app is visible */
  interval: number;
  /** Run once on returning to a visible page before waiting for the next tick. */
  runImmediatelyOnVisible?: boolean;
  /** Optional: multiplier for interval on mobile devices (default: 2x) */
  mobileMultiplier?: number;
  /** Optional: only run when document is visible */
  pauseWhenHidden?: boolean;
}

export interface ManagedTimer {
  id: string;
  stop: () => void;
}

let globalTimerIdCounter = 0;

// Detect mobile device
function isMobile(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined')
    return false;
  const userAgent = navigator.userAgent.toLowerCase();
  const isMobileUA =
    /android|webos|iphone|ipad|ipod|blackberry|iemobile|opera mini/i.test(
      userAgent,
    );
  const isSmallScreen = window.innerWidth <= 768;
  return isMobileUA || isSmallScreen;
}

/**
 * Creates a visibility-aware interval timer that pauses when the app is backgrounded.
 *
 * @example
 * const timer = createVisibilityAwareInterval(
 *   () => console.log('Tick'),
 *   { interval: 30000, mobileMultiplier: 2 }
 * );
 *
 * // Later: timer.stop() to permanently stop
 */
export function createVisibilityAwareInterval(
  callback: TimerCallback,
  options: TimerOptions,
): ManagedTimer {
  const page = typeof document === 'undefined' ? undefined : document;
  const interval = isMobile()
    ? options.interval * (options.mobileMultiplier ?? 2)
    : options.interval;
  let intervalId: ReturnType<typeof setInterval> | null = null;
  let frozen = false;

  async function tick() {
    try {
      await callback();
    } catch (error) {
      console.error('Timer callback error:', error);
    }
  }

  function pause() {
    if (intervalId !== null) clearInterval(intervalId);
    intervalId = null;
  }

  // A resumed page can still be hidden. Check both conditions on initial
  // registration and on every transition, regardless of event order.
  function sync(event?: Event) {
    if (event?.type === 'freeze') frozen = true;
    if (event?.type === 'resume') frozen = false;
    const hidden = page?.visibilityState === 'hidden';
    if (frozen || (hidden && options.pauseWhenHidden !== false)) {
      pause();
    } else if (intervalId === null) {
      intervalId = setInterval(tick, interval);
      if (event && !hidden && options.runImmediatelyOnVisible) void tick();
    }
  }

  const events = ['visibilitychange', 'freeze', 'resume'];
  for (const event of events) page?.addEventListener(event, sync);
  sync();

  return {
    id: `timer_${++globalTimerIdCounter}`,
    stop() {
      for (const event of events) page?.removeEventListener(event, sync);
      pause();
    },
  };
}
