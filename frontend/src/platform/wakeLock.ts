type WakeLockSentinelLike = {
  release: () => Promise<void>;
};

let sentinel: WakeLockSentinelLike | null = null;

/** Keeps the iPad screen awake during piano practice (iOS 16.4+ Safari). */
export async function requestWakeLock(): Promise<boolean> {
  try {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinelLike> };
    };
    if (!nav.wakeLock) return false;
    sentinel = await nav.wakeLock.request('screen');
    return true;
  } catch {
    return false;
  }
}

export async function releaseWakeLock(): Promise<void> {
  if (!sentinel) return;
  try {
    await sentinel.release();
  } catch {
    // Ignore release errors when tab goes hidden
  } finally {
    sentinel = null;
  }
}
