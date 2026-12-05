import html
import io
import json
import os
import re
import secrets
import shutil
import subprocess
import tempfile
import time
import zipfile
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from fastapi import Cookie, FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, HTMLResponse, Response, StreamingResponse
from pydantic import BaseModel
from starlette.background import BackgroundTask
import yt_dlp

from billing import router as billing_router

from database import (
    DATA_DIR,
    STEMS_DIR,
    associate_split_with_card,
    check_split,
    create_library_card,
    get_library_card,
    get_split,
    increment_card_contribution,
    init_db,
    insert_split,
    insert_stem,
    list_splits,
    touch_library_card,
)


CARD_COOKIE = "library_card"
CARD_MAX_AGE = 365 * 24 * 60 * 60  # 1 year
CARD_CODE_RE = re.compile(r"^[A-Z0-9]{5,12}$")


def normalize_card_code(raw: str) -> str:
    """Strip, uppercase, remove spaces/dashes."""
    return re.sub(r"[\s\-]", "", raw.strip().upper())


def set_card_cookie(response: Response, card_id: str) -> None:
    """Set the library_card cookie on a response."""
    response.set_cookie(
        key=CARD_COOKIE,
        value=card_id,
        max_age=CARD_MAX_AGE,
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
    )


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    yield


app = FastAPI(lifespan=lifespan)
app.include_router(billing_router)

ALLOWED_ORIGINS = [
    "http://localhost:5173",
    "http://localhost:5174",
    "http://localhost:5175",  # chopboy dev
    "http://localhost:5176",  # timbral dev
    "http://localhost:4173",
    # *Boy ecosystem origins — needed for the cross-app /api/handoff courier.
    "https://split.boy.dev",
    "https://splitboy.com",
    "https://chord.boy.dev",
    "https://chordboy.com",
    "https://chop.boy.dev",
    "https://chopboy.com",
    "https://timbral.boy.dev",
    "https://timbral.com",
]

if origin := os.environ.get("CORS_ORIGIN"):
    ALLOWED_ORIGINS.append(origin)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
    allow_credentials=True,
    expose_headers=["Content-Disposition"],
)


@app.get("/api/health")
async def api_health() -> dict[str, str]:
    """Small, dependency-free release probe for the API service."""
    return {"status": "ok"}

YOUTUBE_RE = re.compile(
    r"^https?://(www\.)?(youtube\.com/watch\?v=|youtu\.be/|youtube\.com/shorts/)[\w-]+"
)
MAX_DURATION = 15 * 60  # 15 minutes

YDL_BASE = {
    "quiet": True,
    "noplaylist": True,
    "js_runtimes": {"node": {"path": "/usr/local/bin/node"}},
    "remote_components": ["ejs:github"],
}


class URLRequest(BaseModel):
    url: str


class ClaimRequest(BaseModel):
    code: str


def validate_url(url: str) -> None:
    if not YOUTUBE_RE.match(url):
        raise HTTPException(400, "Not a valid YouTube URL")


def extract_info(url: str) -> dict:
    with yt_dlp.YoutubeDL(YDL_BASE) as ydl:
        info = ydl.extract_info(url, download=False)
    if not info:
        raise HTTPException(502, "Could not fetch video info")
    return info


def validate_media_duration(info: dict) -> int:
    """Reject live/unknown-length media before yt-dlp can run without a bound."""
    if info.get("is_live") or info.get("live_status") in {"is_live", "is_upcoming"}:
        raise HTTPException(400, "Live streams are not supported")
    duration = info.get("duration")
    if not isinstance(duration, (int, float)) or duration <= 0:
        raise HTTPException(400, "Could not determine the video's duration")
    if duration > MAX_DURATION:
        raise HTTPException(
            400, f"Video is {int(duration) // 60}:{int(duration) % 60:02d} — max 15 minutes"
        )
    return int(duration)


@app.post("/api/youtube-info")
async def youtube_info(req: URLRequest):
    validate_url(req.url)
    info = await run_in_threadpool(extract_info, req.url)
    duration = validate_media_duration(info)

    return {
        "title": info.get("title"),
        "duration": duration,
        "channel": info.get("channel") or info.get("uploader"),
        "thumbnail": info.get("thumbnail"),
    }


@app.post("/api/youtube-audio")
async def youtube_audio(req: URLRequest):
    validate_url(req.url)
    info = await run_in_threadpool(extract_info, req.url)
    validate_media_duration(info)

    title = re.sub(r'[<>:"/\\|?*\r\n]', "_", info.get("title", "audio"))[:160]

    tmp_path = Path(tempfile.mkdtemp())
    try:
        ydl_opts = {
            **YDL_BASE,
            "format": "bestaudio/best",
            "outtmpl": str(tmp_path / "audio.%(ext)s"),
            "postprocessors": [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "wav",
                }
            ],
        }

        def download() -> None:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                ydl.download([req.url])

        # yt-dlp and ffmpeg are blocking; keep FastAPI's event loop responsive.
        await run_in_threadpool(download)

        wav_file = tmp_path / "audio.wav"
        if not wav_file.exists():
            raise HTTPException(502, "Audio conversion failed")

    except Exception:
        shutil.rmtree(tmp_path, ignore_errors=True)
        raise

    # FileResponse streams from disk and includes Content-Length. Cleanup runs
    # only after the client finishes (or disconnects), avoiding a ~150 MB copy.
    return FileResponse(
        wav_file,
        media_type="audio/wav",
        filename=f"{title}.wav",
        background=BackgroundTask(shutil.rmtree, tmp_path, ignore_errors=True),
    )


# ---------------------------------------------------------------------------
# Handoff courier — cross-app audio transfer for the *Boy ecosystem
#
# chopboy / timbral / chordboy / splitboy are separate origins and cannot share
# IndexedDB. A producer POSTs audio blob(s) here, gets a short token, and opens
# `<target>.boy.dev/?import=<token>`; the receiver GETs the manifest + blobs.
# Storage is on disk under DATA_DIR/handoff, swept on a TTL (no DB needed).
# ---------------------------------------------------------------------------

HANDOFF_DIR = DATA_DIR / "handoff"
HANDOFF_TTL = 60 * 60  # 1 hour
HANDOFF_MAX_FILES = 16
HANDOFF_MAX_BYTES = 200 * 1024 * 1024  # 200 MB per bundle (≈15 min stereo WAV)
HANDOFF_MAX_META = 8 * 1024  # 8 KB metadata cap
HANDOFF_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{8,32}$")  # ASCII-only, no path chars
# Only these mimes are served as-is; anything else is forced to octet-stream so a
# producer can't get the same-origin API to serve attacker-chosen HTML/JS.
HANDOFF_SAFE_MIMES = {"audio/wav", "audio/x-wav", "audio/mpeg", "audio/flac", "audio/ogg", "audio/aiff"}


def _sweep_handoff() -> None:
    """Delete handoff bundles older than the TTL. Best-effort."""
    if not HANDOFF_DIR.exists():
        return
    cutoff = time.time() - HANDOFF_TTL
    for entry in HANDOFF_DIR.iterdir():
        try:
            if entry.is_dir() and entry.stat().st_mtime < cutoff:
                shutil.rmtree(entry, ignore_errors=True)
        except OSError:
            pass


def _safe_filename(name: str) -> str:
    """Strip path separators and CR/LF so the name is safe in a header."""
    name = name.replace("\\", "/").rsplit("/", 1)[-1]
    name = re.sub(r'[\r\n"]', "", name).strip()
    return name[:120] or "audio"


@app.post("/api/handoff")
async def handoff_create(
    files: list[UploadFile] = File(...),
    meta: str = Form("{}"),
):
    """Store audio blob(s) under a fresh token. Returns {token}."""
    if not files:
        raise HTTPException(400, "No files provided")
    if len(files) > HANDOFF_MAX_FILES:
        raise HTTPException(400, f"Too many files (max {HANDOFF_MAX_FILES})")

    if len(meta) > HANDOFF_MAX_META:
        raise HTTPException(400, "Metadata too large")
    try:
        extra = json.loads(meta) if meta else {}
    except json.JSONDecodeError:
        raise HTTPException(400, "Invalid meta JSON")

    _sweep_handoff()

    token = secrets.token_urlsafe(12)
    bundle = HANDOFF_DIR / token
    bundle.mkdir(parents=True, exist_ok=True)

    items = []
    total = 0
    try:
        for i, f in enumerate(files):
            blob_path = bundle / f"{i}.bin"
            # Stream to disk in chunks, enforcing a bundle-wide byte ceiling so a
            # single request can't OOM the worker or fill the disk.
            with open(blob_path, "wb") as out:
                while chunk := await f.read(1 << 20):
                    total += len(chunk)
                    if total > HANDOFF_MAX_BYTES:
                        raise HTTPException(413, "Handoff bundle too large")
                    out.write(chunk)
            items.append(
                {
                    "index": i,
                    "name": _safe_filename(f.filename or f"audio-{i}"),
                    "mime": f.content_type or "application/octet-stream",
                    "size": blob_path.stat().st_size,
                    "url": f"/api/handoff/{token}/{i}",
                }
            )
    except Exception:
        shutil.rmtree(bundle, ignore_errors=True)
        raise

    manifest = {
        "token": token,
        "created_at": time.time(),
        "meta": extra,
        "items": items,
    }
    # Atomic write so a racing reader never sees a half-written manifest.
    tmp = bundle / "manifest.json.tmp"
    with open(tmp, "w") as mf:
        json.dump(manifest, mf)
    os.replace(tmp, bundle / "manifest.json")

    return {"token": token, "count": len(items)}


def _expired(bundle: Path) -> bool:
    """True if the bundle is past TTL (so GET can enforce expiry too, not just POST)."""
    try:
        return bundle.stat().st_mtime < time.time() - HANDOFF_TTL
    except OSError:
        return True


@app.get("/api/handoff/{token}")
async def handoff_manifest(token: str):
    """Return the manifest describing a handoff bundle's items."""
    if not HANDOFF_TOKEN_RE.match(token):
        raise HTTPException(400, "Invalid token")
    bundle = HANDOFF_DIR / token
    manifest_path = bundle / "manifest.json"
    if not manifest_path.exists() or _expired(bundle):
        raise HTTPException(404, "Handoff not found or expired")
    with open(manifest_path) as mf:
        return json.load(mf)


@app.get("/api/handoff/{token}/{index}")
async def handoff_blob(token: str, index: int):
    """Stream one blob from a handoff bundle."""
    if not HANDOFF_TOKEN_RE.match(token):
        raise HTTPException(400, "Invalid token")
    if index < 0 or index >= HANDOFF_MAX_FILES:
        raise HTTPException(400, "Invalid index")
    bundle = HANDOFF_DIR / token
    blob_path = bundle / f"{index}.bin"
    if not blob_path.exists() or _expired(bundle):
        raise HTTPException(404, "Blob not found or expired")

    mime = "application/octet-stream"
    name = f"{index}.bin"
    manifest_path = bundle / "manifest.json"
    if manifest_path.exists():
        with open(manifest_path) as mf:
            manifest = json.load(mf)
        for item in manifest.get("items", []):
            if item.get("index") == index:
                # Only honor whitelisted audio mimes; anything else is served as
                # an opaque download so the same-origin API can't be coerced into
                # serving attacker-chosen HTML/JS inline.
                claimed = item.get("mime", mime)
                mime = claimed if claimed in HANDOFF_SAFE_MIMES else "application/octet-stream"
                name = _safe_filename(item.get("name", name))
                break

    return FileResponse(
        blob_path,
        media_type=mime,
        headers={"Content-Disposition": f'attachment; filename="{name}"'},
    )


# ---------------------------------------------------------------------------
# Library Card endpoints
# ---------------------------------------------------------------------------


@app.get("/api/card/me")
async def api_card_me(library_card: str | None = Cookie(None)):
    """Check if user has a valid library card."""
    if not library_card:
        raise HTTPException(401, "No library card")
    card = await get_library_card(library_card)
    if not card:
        raise HTTPException(401, "Invalid library card")
    await touch_library_card(library_card)
    return card


@app.post("/api/card/claim")
async def api_card_claim(req: ClaimRequest):
    """Claim a library card by code. Sets cookie."""
    code = normalize_card_code(req.code)
    if not CARD_CODE_RE.match(code):
        raise HTTPException(400, "Invalid card code format")
    card = await get_library_card(code)
    if not card:
        raise HTTPException(404, "Card not found")
    await touch_library_card(code)
    response = Response(
        content=json.dumps(card),
        media_type="application/json",
    )
    set_card_cookie(response, code)
    return response


# ---------------------------------------------------------------------------
# Shared Stem Library endpoints
# ---------------------------------------------------------------------------


@app.get("/api/library")
async def api_library(
    q: str | None = Query(None),
    sort: str = Query("recent"),
    page: int = Query(1, ge=1),
    per_page: int = Query(20, ge=1, le=100),
    library_card: str | None = Cookie(None),
):
    """List/search splits. Requires a valid library card."""
    if not library_card:
        raise HTTPException(401, "Library card required")
    card = await get_library_card(library_card)
    if not card:
        raise HTTPException(401, "Invalid library card")
    return await list_splits(q=q, sort=sort, page=page, per_page=per_page)


@app.get("/api/library/check")
async def api_library_check(
    youtube_id: str = Query(...),
    stem_mode: str = Query(...),
):
    """Dedup lookup: check if a split already exists for this youtube_id + stem_mode."""
    split = await check_split(youtube_id, stem_mode)
    if not split:
        return {"exists": False, "split": None}
    return {"exists": True, "split": split}


@app.get("/api/library/{split_id}")
async def api_library_detail(split_id: str):
    """Get a single split with its stems."""
    split = await get_split(split_id)
    if not split:
        raise HTTPException(404, "Split not found")
    return split


@app.post("/api/library")
async def api_library_upload(
    metadata: str = Form(...),
    stems: list[UploadFile] = File(...),
    library_card: str | None = Cookie(None),
):
    """Upload a completed separation. Converts WAV stems to FLAC on disk."""
    try:
        meta = json.loads(metadata)
    except json.JSONDecodeError:
        raise HTTPException(400, "Invalid metadata JSON")

    title = meta.get("title", "Untitled")
    youtube_id = meta.get("youtube_id")
    artist = meta.get("artist")
    duration = meta.get("duration", 0.0)
    stem_mode = meta.get("stem_mode", "4")
    stem_names = meta.get("stem_names", [])
    peaks = meta.get("peaks", {})
    thumbnail_url = meta.get("thumbnail_url")

    # Resolve or create card
    card_id = None
    if library_card:
        card = await get_library_card(library_card)
        if card:
            card_id = library_card

    is_dedup = False

    # Dedup: if youtube_id + stem_mode already exists, return existing
    if youtube_id:
        existing = await check_split(youtube_id, stem_mode)
        if existing:
            is_dedup = True
            # Still issue card if user doesn't have one (they did the work)
            if not card_id:
                card_id = await create_library_card()
            response = Response(
                content=json.dumps(existing),
                media_type="application/json",
            )
            set_card_cookie(response, card_id)
            return response

    created_at = datetime.now(timezone.utc).isoformat()

    try:
        split_id = await insert_split(
            youtube_id=youtube_id,
            title=title,
            artist=artist,
            duration=duration,
            stem_mode=stem_mode,
            stem_names=stem_names,
            peaks=peaks,
            thumbnail_url=thumbnail_url,
            created_at=created_at,
        )
    except Exception as e:
        # Handle UNIQUE constraint violation (concurrent duplicate upload)
        if "UNIQUE" in str(e) and youtube_id:
            existing = await check_split(youtube_id, stem_mode)
            if existing:
                if not card_id:
                    card_id = await create_library_card()
                response = Response(
                    content=json.dumps(existing),
                    media_type="application/json",
                )
                set_card_cookie(response, card_id)
                return response
        raise HTTPException(500, f"Database error: {e}")

    # Create directory for this split's stems
    split_dir = STEMS_DIR / split_id
    split_dir.mkdir(parents=True, exist_ok=True)

    for stem_file in stems:
        stem_name = Path(stem_file.filename or "unknown").stem
        flac_path = split_dir / f"{stem_name}.flac"

        # Write uploaded WAV to temp file, convert to FLAC via ffmpeg
        tmp_wav = split_dir / f"{stem_name}.wav.tmp"
        try:
            with open(tmp_wav, "wb") as f:
                content = await stem_file.read()
                f.write(content)

            result = subprocess.run(
                [
                    "ffmpeg", "-y", "-i", str(tmp_wav),
                    "-c:a", "flac", "-compression_level", "5",
                    str(flac_path),
                ],
                capture_output=True,
                timeout=120,
            )
            if result.returncode != 0:
                raise HTTPException(500, f"ffmpeg failed for {stem_name}: {result.stderr.decode()}")
        finally:
            tmp_wav.unlink(missing_ok=True)

        file_size = flac_path.stat().st_size
        await insert_stem(
            split_id=split_id,
            stem_name=stem_name,
            file_path=str(flac_path),
            file_size_bytes=file_size,
        )

    # Card logic: create if needed, associate, increment
    if not card_id:
        card_id = await create_library_card()
    if not is_dedup:
        await increment_card_contribution(card_id)
    await associate_split_with_card(split_id, card_id)

    split_data = await get_split(split_id)
    response = Response(
        content=json.dumps(split_data),
        media_type="application/json",
    )
    set_card_cookie(response, card_id)
    return response


@app.get("/api/model/{filename}")
async def api_model_file(filename: str):
    """Serve ONNX model files from DATA_DIR/models/."""
    if not re.match(r"^[\w.-]+\.onnx$", filename):
        raise HTTPException(400, "Invalid filename")
    model_path = DATA_DIR / "models" / filename
    if not model_path.exists():
        raise HTTPException(404, "Model not found")
    return FileResponse(
        model_path,
        media_type="application/octet-stream",
        headers={"Cache-Control": "public, max-age=2592000, immutable"},
    )


@app.get("/api/stems/{split_id}/{stem_name}.flac")
async def api_stem_file(split_id: str, stem_name: str):
    """Stream a single FLAC stem file."""
    split = await get_split(split_id)
    if not split:
        raise HTTPException(404, "Split not found")

    flac_path = STEMS_DIR / split_id / f"{stem_name}.flac"
    if not flac_path.exists():
        raise HTTPException(404, "Stem file not found")

    return FileResponse(
        flac_path,
        media_type="audio/flac",
        filename=f"{stem_name}.flac",
        headers={"Content-Disposition": f'attachment; filename="{stem_name}.flac"'},
    )


@app.get("/api/stems/{split_id}/all.zip")
async def api_stems_zip(split_id: str):
    """ZIP of all FLAC stems for a split."""
    split = await get_split(split_id)
    if not split:
        raise HTTPException(404, "Split not found")

    split_dir = STEMS_DIR / split_id
    if not split_dir.exists():
        raise HTTPException(404, "Stems directory not found")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as zf:
        for stem in split.get("stems", []):
            path = Path(stem["file_path"])
            if path.exists():
                zf.write(path, f"{stem['stem_name']}.flac")

    buf.seek(0)
    title = re.sub(r'[<>:"/\\|?*]', "_", split.get("title", "stems"))
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{title}_stems.zip"'},
    )


# ---------------------------------------------------------------------------
# Share pages
# ---------------------------------------------------------------------------


def _get_base_url(request: Request) -> str:
    """Derive the public base URL from the request."""
    proto = request.headers.get("x-forwarded-proto", "https")
    host = request.headers.get("host", "localhost")
    return f"{proto}://{host}"


def _format_duration(seconds: float) -> str:
    m = int(seconds) // 60
    s = int(seconds) % 60
    return f"{m}:{s:02d}"


def render_share_page(split: dict, stem_name: str | None, base_url: str) -> str:
    """Render a standalone HTML share page with OG tags and inline audio players."""
    title = html.escape(split.get("title", "Untitled"))
    artist = html.escape(split.get("artist", "") or "")
    duration = split.get("duration", 0)
    duration_str = _format_duration(duration)
    split_id = split["id"]
    stem_names: list[str] = split.get("stem_names", [])
    peaks: dict[str, list[float]] = split.get("peaks", {})

    thumbnail_url = split.get("thumbnail_url", "") or ""

    # OG metadata (absolute URLs for social crawlers)
    if stem_name:
        og_title = f"{title} — {stem_name.capitalize()}"
        og_description = f"Isolated {stem_name} stem — Listen on splitboy"
        og_url = f"{base_url}/share/{split_id}/{stem_name}"
        display_stems = [stem_name] if stem_name in stem_names else []
    else:
        og_title = title
        og_description = f"Stems: {', '.join(s.capitalize() for s in stem_names)} — Listen on splitboy"
        og_url = f"{base_url}/share/{split_id}"
        display_stems = stem_names

    # Build stem player HTML (relative URLs for actual playback)
    players_html = ""
    for sn in display_stems:
        stem_peaks = peaks.get(sn, [])
        audio_path = f"/api/stems/{split_id}/{sn}.flac"
        peaks_json = json.dumps(stem_peaks)
        players_html += f"""
        <div class="stem" data-peaks='{peaks_json}' data-src="{html.escape(audio_path)}">
            <div class="stem-header">
                <span class="stem-label">{html.escape(sn.capitalize())}</span>
                <button class="play-btn" aria-label="Play {html.escape(sn)}">
                    <svg class="icon-play" viewBox="0 0 24 24" fill="currentColor" width="16" height="16"><path d="M8 5v14l11-7z"/></svg>
                    <svg class="icon-pause" viewBox="0 0 24 24" fill="currentColor" width="16" height="16" style="display:none"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>
                </button>
                <div style="flex:1"></div>
                <a class="dl-btn" href="{html.escape(audio_path)}" download aria-label="Download {html.escape(sn)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" width="14" height="14"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v12m0 0l-4-4m4 4l4-4M4 18h16"/></svg></a>
            </div>
            <canvas class="waveform" height="40"></canvas>
        </div>
        """

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>{og_title}</title>
<meta property="og:title" content="{og_title}"/>
<meta property="og:description" content="{og_description}"/>
<meta property="og:url" content="{og_url}"/>
<meta property="og:type" content="music.song"/>
{"<meta property='og:image' content='" + html.escape(thumbnail_url) + "'/>" if thumbnail_url else ""}
<meta name="twitter:card" content="{"summary_large_image" if thumbnail_url else "summary"}"/>
<style>
*{{margin:0;padding:0;box-sizing:border-box}}
body{{background:#0c0c0c;color:#e4e4e7;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;min-height:100vh;display:flex;flex-direction:column;align-items:center}}
.container{{max-width:640px;width:100%;padding:24px 16px}}
.top-bar{{display:flex;align-items:center;justify-content:space-between;margin-bottom:20px}}
.top-bar .meta h1{{font-size:16px;font-weight:600;line-height:1.3}}
.top-bar .meta .artist{{font-size:13px;color:#71717a;margin-top:2px}}
.top-bar .meta .duration{{font-size:11px;color:#52525b;margin-top:4px}}
.try-link{{font-size:11px;color:#52525b;text-decoration:none;white-space:nowrap;flex-shrink:0}}
.try-link:hover{{color:#a1a1aa}}
.stem{{background:rgba(255,255,255,0.02);border:1px solid rgba(255,255,255,0.06);border-radius:8px;padding:8px 12px;margin-bottom:8px}}
.stem-header{{display:flex;align-items:center;gap:8px;margin-bottom:6px}}
.stem-label{{font-size:12px;font-weight:500;color:#a1a1aa;width:80px;flex-shrink:0}}
.play-btn{{width:28px;height:28px;border-radius:50%;background:rgba(255,255,255,0.06);border:none;color:#e4e4e7;cursor:pointer;display:flex;align-items:center;justify-content:center;flex-shrink:0}}
.play-btn:hover{{background:rgba(255,255,255,0.1)}}
.waveform{{width:100%;height:40px;cursor:pointer;border-radius:4px}}
.dl-btn{{display:flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:50%;color:#71717a;text-decoration:none;flex-shrink:0}}
.dl-btn:hover{{background:rgba(255,255,255,0.06);color:#e4e4e7}}
.footer{{margin-top:32px;font-size:10px;color:#3f3f46;text-align:center}}
</style>
</head>
<body>
<div class="container">
    <div class="top-bar">
        <div class="meta">
            <h1>{title}</h1>
            {"<p class='artist'>" + artist + "</p>" if artist else ""}
            <p class="duration">{duration_str}</p>
        </div>
        <a class="try-link" href="{base_url}">try splitboy</a>
    </div>
    {players_html}
    <p class="footer">splitboy web</p>
</div>
<script>
(function(){{
    document.querySelectorAll('.stem').forEach(function(el){{
        var peaks=JSON.parse(el.dataset.peaks||'[]');
        var src=el.dataset.src;
        var canvas=el.querySelector('.waveform');
        var playBtn=el.querySelector('.play-btn');
        var iconPlay=el.querySelector('.icon-play');
        var iconPause=el.querySelector('.icon-pause');
        var audio=null;
        var playing=false;
        var progress=0;

        function draw(p){{
            var ctx=canvas.getContext('2d');
            if(!ctx)return;
            var dpr=window.devicePixelRatio||1;
            var w=canvas.clientWidth;
            var h=canvas.clientHeight;
            canvas.width=w*dpr;
            canvas.height=h*dpr;
            ctx.scale(dpr,dpr);
            ctx.clearRect(0,0,w,h);
            var n=peaks.length;
            if(n===0)return;
            var barW=w/n;
            var gap=Math.max(0.8,barW*0.2);
            var drawW=barW-gap;
            for(var i=0;i<n;i++){{
                var x=i*barW+gap/2;
                var ph=Math.max(1,(peaks[i]||0)*h*0.85);
                var y=(h-ph)/2;
                ctx.fillStyle=i/n<=p?'rgba(255,255,255,0.8)':'rgba(255,255,255,0.15)';
                ctx.beginPath();
                ctx.roundRect(x,y,drawW,ph,1);
                ctx.fill();
            }}
        }}

        draw(0);

        canvas.addEventListener('click',function(e){{
            if(!audio||!isFinite(audio.duration)||audio.duration<=0)return;
            var rect=canvas.getBoundingClientRect();
            var pct=Math.max(0,Math.min(1,(e.clientX-rect.left)/rect.width));
            audio.currentTime=pct*audio.duration;
        }});

        playBtn.addEventListener('click',function(){{
            if(playing){{
                audio.pause();
                playing=false;
                iconPlay.style.display='';
                iconPause.style.display='none';
                return;
            }}
            if(!audio){{
                audio=new Audio(src);
                audio.addEventListener('timeupdate',function(){{
                    if(isFinite(audio.duration)&&audio.duration>0){{
                        progress=audio.currentTime/audio.duration;
                        draw(progress);
                    }}
                }});
                audio.addEventListener('ended',function(){{
                    playing=false;
                    progress=0;
                    draw(0);
                    iconPlay.style.display='';
                    iconPause.style.display='none';
                }});
            }}
            audio.play();
            playing=true;
            iconPlay.style.display='none';
            iconPause.style.display='';
        }});

        window.addEventListener('resize',function(){{draw(progress)}});
    }});
}})();
</script>
</body>
</html>"""


@app.get("/share/{split_id}/{stem_name}")
async def share_stem_page(split_id: str, stem_name: str, request: Request):
    """Share page for a single stem."""
    split = await get_split(split_id)
    if not split:
        raise HTTPException(404, "Split not found")
    if stem_name not in split.get("stem_names", []):
        raise HTTPException(404, "Stem not found")
    base_url = _get_base_url(request)
    return HTMLResponse(render_share_page(split, stem_name, base_url))


@app.get("/share/{split_id}")
async def share_song_page(split_id: str, request: Request):
    """Share page for a full song (all stems)."""
    split = await get_split(split_id)
    if not split:
        raise HTTPException(404, "Split not found")
    base_url = _get_base_url(request)
    return HTMLResponse(render_share_page(split, None, base_url))
