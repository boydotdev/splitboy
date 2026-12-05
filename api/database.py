import json
import os
import secrets
import string
import uuid
from datetime import datetime, timezone
from pathlib import Path

import aiosqlite

DATA_DIR = Path(os.environ.get("SPLITBOY_DATA_DIR", "/data"))
# SQLite DB lives on local filesystem (CIFS/NFS don't support SQLite locking).
# Stems (large FLAC files) live on NAS via DATA_DIR.
DB_PATH = Path(os.environ.get("SPLITBOY_DB_PATH", str(DATA_DIR / "splitboy.db")))
STEMS_DIR = DATA_DIR / "stems"

CARD_CHARS = string.ascii_uppercase + string.digits


async def init_db() -> None:
    """Create tables and configure WAL mode."""
    STEMS_DIR.mkdir(parents=True, exist_ok=True)
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute(
            """
            CREATE TABLE IF NOT EXISTS splits (
                id TEXT PRIMARY KEY,
                youtube_id TEXT,
                title TEXT NOT NULL,
                artist TEXT,
                duration REAL NOT NULL,
                stem_mode TEXT NOT NULL,
                stem_names TEXT NOT NULL,
                peaks TEXT NOT NULL,
                thumbnail_url TEXT,
                created_at TEXT NOT NULL,
                UNIQUE(youtube_id, stem_mode)
            )
            """
        )
        await db.execute(
            """
            CREATE TABLE IF NOT EXISTS stems (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                split_id TEXT NOT NULL REFERENCES splits(id) ON DELETE CASCADE,
                stem_name TEXT NOT NULL,
                file_path TEXT NOT NULL,
                file_size_bytes INTEGER NOT NULL,
                UNIQUE(split_id, stem_name)
            )
            """
        )
        await db.execute(
            """
            CREATE TABLE IF NOT EXISTS library_cards (
                id TEXT PRIMARY KEY,
                created_at TEXT NOT NULL,
                last_used_at TEXT NOT NULL,
                contribution_count INTEGER NOT NULL DEFAULT 0
            )
            """
        )
        await db.execute("""
            CREATE TABLE IF NOT EXISTS desktop_link_redemptions (
                digest TEXT PRIMARY KEY,
                expires_at INTEGER NOT NULL
            )
        """)
        await db.execute("""
            CREATE INDEX IF NOT EXISTS desktop_link_expires
            ON desktop_link_redemptions(expires_at)
        """)
        # Migration: add card_id column to splits (idempotent)
        try:
            await db.execute("ALTER TABLE splits ADD COLUMN card_id TEXT")
        except Exception:
            pass  # Column already exists

        await db.commit()

        # Seed admin card
        await _seed_admin_card(db)


async def consume_desktop_link(digest: str, now: int, expires_at: int) -> bool:
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute("DELETE FROM desktop_link_redemptions WHERE expires_at < ?", (now,))
        cursor = await db.execute(
            "INSERT OR IGNORE INTO desktop_link_redemptions (digest, expires_at) VALUES (?, ?)",
            (digest, expires_at),
        )
        await db.commit()
        return cursor.rowcount == 1


async def _seed_admin_card(db: aiosqlite.Connection) -> None:
    """Insert the admin card if it doesn't exist."""
    cursor = await db.execute(
        "SELECT id FROM library_cards WHERE id = ?", ("BDWONG",)
    )
    if not await cursor.fetchone():
        now = datetime.now(timezone.utc).isoformat()
        await db.execute(
            "INSERT INTO library_cards (id, created_at, last_used_at, contribution_count) VALUES (?, ?, ?, ?)",
            ("BDWONG", now, now, 0),
        )
        await db.commit()


def generate_card_id() -> str:
    """Generate a 12-char uppercase alphanumeric card ID."""
    return "".join(secrets.choice(CARD_CHARS) for _ in range(12))


async def create_library_card() -> str:
    """Create a new library card. Returns the card ID."""
    card_id = generate_card_id()
    now = datetime.now(timezone.utc).isoformat()
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute(
            "INSERT INTO library_cards (id, created_at, last_used_at, contribution_count) VALUES (?, ?, ?, ?)",
            (card_id, now, now, 0),
        )
        await db.commit()
    return card_id


async def get_library_card(card_id: str) -> dict | None:
    """Fetch a library card by ID."""
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row
        cursor = await db.execute(
            "SELECT * FROM library_cards WHERE id = ?", (card_id,)
        )
        row = await cursor.fetchone()
        if not row:
            return None
        return {
            "card_id": row["id"],
            "created_at": row["created_at"],
            "last_used_at": row["last_used_at"],
            "contribution_count": row["contribution_count"],
        }


async def touch_library_card(card_id: str) -> None:
    """Update last_used_at timestamp."""
    now = datetime.now(timezone.utc).isoformat()
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute(
            "UPDATE library_cards SET last_used_at = ? WHERE id = ?",
            (now, card_id),
        )
        await db.commit()


async def increment_card_contribution(card_id: str) -> None:
    """Bump contribution count and last_used_at."""
    now = datetime.now(timezone.utc).isoformat()
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute(
            "UPDATE library_cards SET contribution_count = contribution_count + 1, last_used_at = ? WHERE id = ?",
            (now, card_id),
        )
        await db.commit()


async def associate_split_with_card(split_id: str, card_id: str) -> None:
    """Set the card_id FK on a split."""
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute(
            "UPDATE splits SET card_id = ? WHERE id = ?",
            (card_id, split_id),
        )
        await db.commit()


async def insert_split(
    *,
    youtube_id: str | None,
    title: str,
    artist: str | None,
    duration: float,
    stem_mode: str,
    stem_names: list[str],
    peaks: dict[str, list[float]],
    thumbnail_url: str | None,
    created_at: str,
) -> str:
    """Insert a split record. Returns the new split id."""
    split_id = str(uuid.uuid4())
    async with aiosqlite.connect(DB_PATH) as db:

        await db.execute(
            """
            INSERT INTO splits (id, youtube_id, title, artist, duration, stem_mode,
                                stem_names, peaks, thumbnail_url, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                split_id,
                youtube_id,
                title,
                artist,
                duration,
                stem_mode,
                json.dumps(stem_names),
                json.dumps(peaks),
                thumbnail_url,
                created_at,
            ),
        )
        await db.commit()
    return split_id


async def insert_stem(
    *, split_id: str, stem_name: str, file_path: str, file_size_bytes: int
) -> int:
    """Insert a stem record. Returns the new stem row id."""
    async with aiosqlite.connect(DB_PATH) as db:

        cursor = await db.execute(
            """
            INSERT INTO stems (split_id, stem_name, file_path, file_size_bytes)
            VALUES (?, ?, ?, ?)
            """,
            (split_id, stem_name, file_path, file_size_bytes),
        )
        await db.commit()
        return cursor.lastrowid  # type: ignore[return-value]


async def get_split(split_id: str) -> dict | None:
    """Fetch a single split by id, including its stems."""
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row
        cursor = await db.execute("SELECT * FROM splits WHERE id = ?", (split_id,))
        row = await cursor.fetchone()
        if not row:
            return None
        split = _row_to_split(row)
        split["stems"] = await _get_stems(db, split_id)
        return split


async def list_splits(
    q: str | None = None,
    sort: str = "recent",
    page: int = 1,
    per_page: int = 20,
) -> dict:
    """List splits with optional search and pagination."""
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row

        where = ""
        params: list[str | int] = []
        if q:
            where = "WHERE title LIKE ? OR artist LIKE ?"
            params = [f"%{q}%", f"%{q}%"]

        order = "created_at DESC" if sort == "recent" else "title ASC"
        offset = (page - 1) * per_page

        # Count
        count_cursor = await db.execute(
            f"SELECT COUNT(*) FROM splits {where}", params
        )
        count_row = await count_cursor.fetchone()
        total = count_row[0] if count_row else 0  # type: ignore[index]

        # Fetch page
        cursor = await db.execute(
            f"SELECT * FROM splits {where} ORDER BY {order} LIMIT ? OFFSET ?",
            [*params, per_page, offset],
        )
        rows = await cursor.fetchall()
        splits = [_row_to_split(row) for row in rows]

        return {
            "splits": splits,
            "total": total,
            "page": page,
            "per_page": per_page,
        }


async def check_split(youtube_id: str, stem_mode: str) -> dict | None:
    """Check if a split already exists for this youtube_id + stem_mode."""
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row
        cursor = await db.execute(
            "SELECT * FROM splits WHERE youtube_id = ? AND stem_mode = ?",
            (youtube_id, stem_mode),
        )
        row = await cursor.fetchone()
        if not row:
            return None
        split = _row_to_split(row)
        split["stems"] = await _get_stems(db, split["id"])
        return split


async def get_stems_for_split(split_id: str) -> list[dict]:
    """Get all stem records for a split."""
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row
        return await _get_stems(db, split_id)


def _row_to_split(row: aiosqlite.Row) -> dict:
    return {
        "id": row["id"],
        "youtube_id": row["youtube_id"],
        "title": row["title"],
        "artist": row["artist"],
        "duration": row["duration"],
        "stem_mode": row["stem_mode"],
        "stem_names": json.loads(row["stem_names"]),
        "peaks": json.loads(row["peaks"]),
        "thumbnail_url": row["thumbnail_url"],
        "created_at": row["created_at"],
    }


async def _get_stems(db: aiosqlite.Connection, split_id: str) -> list[dict]:
    cursor = await db.execute(
        "SELECT stem_name, file_path, file_size_bytes FROM stems WHERE split_id = ?",
        (split_id,),
    )
    rows = await cursor.fetchall()
    return [
        {
            "stem_name": row["stem_name"],
            "file_path": row["file_path"],
            "file_size_bytes": row["file_size_bytes"],
        }
        for row in rows
    ]
