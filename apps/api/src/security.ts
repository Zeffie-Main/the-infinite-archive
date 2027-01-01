const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1"]);

export function isLoopbackAuthority(authority: string): boolean {
  try {
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(authority)) return false;
    return LOOPBACK_NAMES.has(new URL(`http://${authority}`).hostname.replace(/^\[|\]$/g, ""));
  } catch {
    return false;
  }
}

export function isAllowedOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:" && parsed.origin === origin && isLoopbackAuthority(parsed.host);
  } catch {
    return false;
  }
}
