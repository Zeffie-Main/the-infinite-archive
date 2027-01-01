import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

function within(root: string, candidate: string): boolean {
  const offset = relative(resolve(root), resolve(candidate));
  return Boolean(offset) && offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

/**
 * The window may show the local shell pages and the app origin only. Everything
 * else, including a lookalike directory or another loopback port, is refused.
 */
export function isAllowedNavigation(target: string, options: { appOrigin?: string; staticRoot: string }): boolean {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  if (options.appOrigin && url.origin === options.appOrigin) return true;
  if (url.protocol !== "file:") return false;
  let path: string;
  try {
    path = fileURLToPath(url);
  } catch {
    return false;
  }
  return within(options.staticRoot, path) && /\.html$/iu.test(path);
}
