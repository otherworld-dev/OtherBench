/**
 * The Android app (`android/` in the repo) shows this web UI in a WebView and
 * adds `window.OtherBenchAndroid`, a message port it listens on for this
 * server's origin only (androidx.webkit's addWebMessageListener). The app has
 * its own notifications (a stream from `/api/push/stream`, not Web Push, which
 * a WebView can't receive), so Settings → Notifications sends the person to
 * the app's own settings instead of offering Web Push.
 */
interface AndroidBridge {
  postMessage(message: string): void;
}

const bridge = (): AndroidBridge | null => {
  if (typeof window === 'undefined') return null;
  const b = (window as unknown as { OtherBenchAndroid?: AndroidBridge }).OtherBenchAndroid;
  return b && typeof b.postMessage === 'function' ? b : null;
};

/** Whether this page is running inside the Android app. */
export function inAndroidApp(): boolean {
  return bridge() !== null;
}

/** Opens the app's own settings screen (server address, notifications). */
export function openAndroidAppSettings(): void {
  bridge()?.postMessage('open-settings');
}
