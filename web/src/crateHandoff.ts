export interface CrateHandoff {
  youtubeUrl: string;
  sourceKey: string;
  legacySourceKey: string;
  stemMode: "2" | "4";
}

const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com"]);

export function youtubeVideoId(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.hostname === "youtu.be") return validVideoId(url.pathname.slice(1));
    if (!YOUTUBE_HOSTS.has(url.hostname)) return null;
    if (url.pathname === "/watch") return validVideoId(url.searchParams.get("v"));
    const match = url.pathname.match(/^\/(?:shorts|live|embed)\/([^/?]+)/);
    return validVideoId(match?.[1] ?? null);
  } catch {
    return null;
  }
}

function validVideoId(value: string | null): string | null {
  return value && /^[\w-]{6,}$/.test(value) ? value : null;
}

export function parseCrateHandoff(search: string): CrateHandoff | null {
  const params = new URLSearchParams(search);
  if (params.get("source") !== "crate-boy") return null;
  const youtubeUrl = params.get("youtube")?.trim();
  if (!youtubeUrl) return null;
  const videoId = youtubeVideoId(youtubeUrl);
  if (!videoId) return null;
  const stemMode = params.get("stems") === "4" ? "4" : "2";
  const legacySourceKey = `youtube:${videoId}`;
  return { youtubeUrl, sourceKey: `${legacySourceKey}:${stemMode}`, legacySourceKey, stemMode };
}
