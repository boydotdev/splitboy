/**
 * Karaoke Boy surface detection.
 *
 * The karaoke experience activates in two ways without disturbing the
 * Splitboy root app:
 *   1. the dedicated `/karaoke` path on any host, and
 *   2. the root of a `karaoke.*` host, including karaoke.boy.dev.
 *
 * Imported eagerly by main.tsx, so this module must stay tiny and must not
 * import the App or Karaoke chunks.
 */

export interface KaraokeLocationLike {
  hostname: string;
  pathname: string;
}

export function isKaraokeHost(hostname: string): boolean {
  return /^karaoke\./i.test(hostname);
}

export function isKaraokeSurface(location: KaraokeLocationLike): boolean {
  if (isKaraokeHost(location.hostname)) return true;
  return location.pathname === "/karaoke" || location.pathname.startsWith("/karaoke/");
}

/** The path Karaoke Boy lives at on the current host. */
export function karaokeBasePath(hostname: string): string {
  return isKaraokeHost(hostname) ? "/" : "/karaoke";
}

/** Where "open Splitboy" should point from the karaoke surface. */
export function splitboyHref(location: {
  hostname: string;
  protocol: string;
  host: string;
}): string {
  if (!isKaraokeHost(location.hostname)) return "/";
  if (/^karaoke\.boy\.(?:dev|localhost)$/i.test(location.hostname)) {
    return `${location.protocol}//${location.host.replace(/^karaoke\./i, "split.")}/`;
  }
  return `${location.protocol}//${location.host.replace(/^karaoke\./i, "")}/`;
}
