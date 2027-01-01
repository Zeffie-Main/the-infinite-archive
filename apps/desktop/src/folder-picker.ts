/**
 * The folder dialog belongs to the app's own page only. A shell page, a lookalike
 * host or another loopback port never shares the app origin.
 */
export function isAppSender(frameUrl: string | undefined, appOrigin: string | undefined): boolean {
  if (!frameUrl || !appOrigin) return false;
  try {
    return new URL(frameUrl).origin === appOrigin;
  } catch {
    return false;
  }
}
