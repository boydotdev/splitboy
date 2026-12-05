/**
 * IndexedDB persistence layer.
 *
 * Stores track metadata (tiny) and stem WAV blobs (large) separately so
 * the main thread only holds metadata + pre-computed waveform peaks in
 * memory. Blobs are loaded on demand for playback and released when the
 * track is collapsed.
 *
 * Schema:
 *   tracks  – { id (auto), fileName, duration, sampleRate, stemMode, createdAt, peaks }
 *   stems   – { key: "trackId:stemName", trackId, stemName, wavBlob }
 *   karaoke_transcripts – timed local lyrics keyed by trackId
 */

import { normalizeSyncOffsetMs, normalizeWordTimestamps } from "./karaoke/lyrics";
import {
  KARAOKE_TRANSCRIPT_VERSION,
  type KaraokeModelIdentity,
  type KaraokeTranscript,
  type KaraokeTranscriptRecord,
} from "./karaoke/types";

const DB_NAME = "websplits";
const DB_VERSION = 3;
const TRACKS_STORE = "tracks";
const STEMS_STORE = "stems";
const JOBS_STORE = "jobs";
const CHUNKS_STORE = "chunk_results";
const KARAOKE_TRANSCRIPTS_STORE = "karaoke_transcripts";

export type StemMode = "2" | "4";

export interface TrackRecord {
  id: number;
  fileName: string;
  duration: number;
  sampleRate: number;
  stemMode: StemMode;
  createdAt: number;
  /** Pre-computed waveform peaks per stem (200 values each, 0-1 range). */
  peaks: Record<string, number[]>;
  /** Which stem names are stored for this track. */
  stemNames: string[];
  /** Stable identity supplied by an importing app, used to avoid duplicate splits. */
  sourceKey?: string;
}

export interface JobRecord {
  id: number;
  fileData: Blob | ArrayBuffer;
  fileName: string;
  stemMode: StemMode;
  totalChunks: number;
  createdAt: number;
  sourceKey?: string;
}

let databasePromise: Promise<IDBDatabase> | null = null;

function openDB(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(TRACKS_STORE)) {
        db.createObjectStore(TRACKS_STORE, { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(STEMS_STORE)) {
        db.createObjectStore(STEMS_STORE);
      }
      if (!db.objectStoreNames.contains(JOBS_STORE)) {
        db.createObjectStore(JOBS_STORE, { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(CHUNKS_STORE)) {
        db.createObjectStore(CHUNKS_STORE);
      }
      if (!db.objectStoreNames.contains(KARAOKE_TRANSCRIPTS_STORE)) {
        db.createObjectStore(KARAOKE_TRANSCRIPTS_STORE, { keyPath: "trackId" });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        databasePromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      databasePromise = null;
      reject(request.error);
    };
  });
  return databasePromise;
}

/** Save a new track record. Returns the auto-generated id. */
export async function saveTrack(
  track: Omit<TrackRecord, "id">,
): Promise<number> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TRACKS_STORE, "readwrite");
    const store = tx.objectStore(TRACKS_STORE);
    const request = store.add(track);
    request.onsuccess = () => resolve(request.result as number);
    request.onerror = () => reject(request.error);
  });
}

/** Replace metadata for an existing track after its stems are committed. */
export async function updateTrack(track: TrackRecord): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction(TRACKS_STORE, "readwrite").objectStore(TRACKS_STORE).put(track);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

/** Save a stem WAV blob for a given track. */
export async function saveStemBlob(
  trackId: number,
  stemName: string,
  wavBlob: Blob,
): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STEMS_STORE, "readwrite");
    const store = tx.objectStore(STEMS_STORE);
    const key = `${trackId}:${stemName}`;
    const request = store.put(wavBlob, key);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

/** Load all track records (metadata only, no blobs). */
export async function getAllTracks(): Promise<TrackRecord[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TRACKS_STORE, "readonly");
    const store = tx.objectStore(TRACKS_STORE);
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result as TrackRecord[]);
    request.onerror = () => reject(request.error);
  });
}

/** Load a single stem WAV blob from storage. */
export async function getStemBlob(
  trackId: number,
  stemName: string,
): Promise<Blob | null> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STEMS_STORE, "readonly");
    const store = tx.objectStore(STEMS_STORE);
    const key = `${trackId}:${stemName}`;
    const request = store.get(key);
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error);
  });
}

/** Load multiple stem blobs for a track at once. */
export async function getTrackStemBlobs(
  trackId: number,
  stemNames: string[],
): Promise<Record<string, Blob>> {
  if (stemNames.length === 0) return {};
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STEMS_STORE, "readonly");
    const store = tx.objectStore(STEMS_STORE);
    const results: Record<string, Blob> = {};
    let completed = 0;

    for (const name of stemNames) {
      const key = `${trackId}:${name}`;
      const request = store.get(key);
      request.onsuccess = () => {
        if (request.result) {
          results[name] = request.result;
        }
        completed++;
        if (completed === stemNames.length) {
          resolve(results);
        }
      };
      request.onerror = () => reject(request.error);
    }
  });
}

/** Delete a track and all its stem blobs. */
export async function deleteTrack(track: TrackRecord): Promise<void> {
  const db = await openDB();

  // Delete stem blobs
  const stemTx = db.transaction(STEMS_STORE, "readwrite");
  const stemStore = stemTx.objectStore(STEMS_STORE);
  for (const name of track.stemNames) {
    stemStore.delete(`${track.id}:${name}`);
  }
  await new Promise<void>((resolve, reject) => {
    stemTx.oncomplete = () => resolve();
    stemTx.onerror = () => reject(stemTx.error);
  });

  // Karaoke lyrics are derived from the vocals stem and must not outlive it.
  const transcriptTx = db.transaction(KARAOKE_TRANSCRIPTS_STORE, "readwrite");
  transcriptTx.objectStore(KARAOKE_TRANSCRIPTS_STORE).delete(track.id);
  await new Promise<void>((resolve, reject) => {
    transcriptTx.oncomplete = () => resolve();
    transcriptTx.onerror = () => reject(transcriptTx.error);
  });

  // Delete track record
  const trackTx = db.transaction(TRACKS_STORE, "readwrite");
  const trackStore = trackTx.objectStore(TRACKS_STORE);
  trackStore.delete(track.id);
  await new Promise<void>((resolve, reject) => {
    trackTx.oncomplete = () => resolve();
    trackTx.onerror = () => reject(trackTx.error);
  });
}

/** Clear all tracks and stems. */
export async function clearAll(): Promise<void> {
  const db = await openDB();
  const tx = db.transaction([TRACKS_STORE, STEMS_STORE, KARAOKE_TRANSCRIPTS_STORE], "readwrite");
  tx.objectStore(TRACKS_STORE).clear();
  tx.objectStore(STEMS_STORE).clear();
  tx.objectStore(KARAOKE_TRANSCRIPTS_STORE).clear();
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ---------------------------------------------------------------------------
// Karaoke transcript helpers
// ---------------------------------------------------------------------------

function karaokeModelIdentity(value: unknown): KaraokeModelIdentity | null {
  if (!value || typeof value !== "object") return null;
  const model = value as Record<string, unknown>;
  if (
    typeof model.id !== "string" || !model.id
    || typeof model.revision !== "string" || !model.revision
    || typeof model.runtime !== "string" || !model.runtime
    || (model.device !== "wasm" && model.device !== "webgpu")
  ) {
    return null;
  }
  return {
    id: model.id,
    revision: model.revision,
    runtime: model.runtime,
    device: model.device,
  };
}

function normalizedTranscriptRecord(value: unknown): KaraokeTranscriptRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const trackId = typeof record.trackId === "number" && Number.isSafeInteger(record.trackId) && record.trackId > 0
    ? record.trackId
    : null;
  const createdAt = typeof record.createdAt === "number" && Number.isFinite(record.createdAt) && record.createdAt > 0
    ? record.createdAt
    : null;
  const model = karaokeModelIdentity(record.model);
  if (record.version !== KARAOKE_TRANSCRIPT_VERSION || trackId === null || createdAt === null || !model) {
    return null;
  }
  const language = record.language === null
    ? null
    : typeof record.language === "string" && record.language.trim()
      ? record.language.trim()
      : null;
  return {
    version: KARAOKE_TRANSCRIPT_VERSION,
    trackId,
    words: normalizeWordTimestamps(record.words),
    model,
    language,
    createdAt,
    offsetMs: normalizeSyncOffsetMs(record.offsetMs),
  };
}

/** Save a transcript, atomically replacing any older transcript for the track. */
export async function saveKaraokeTranscript(
  trackId: number,
  transcript: KaraokeTranscript,
): Promise<KaraokeTranscriptRecord> {
  const record = normalizedTranscriptRecord({
    ...transcript,
    version: KARAOKE_TRANSCRIPT_VERSION,
    trackId,
  });
  if (!record) throw new Error("Cannot save an invalid timed transcript.");
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(KARAOKE_TRANSCRIPTS_STORE, "readwrite")
      .objectStore(KARAOKE_TRANSCRIPTS_STORE)
      .put(record);
    request.onsuccess = () => resolve(record);
    request.onerror = () => reject(request.error);
  });
}

/** Load every saved karaoke transcript. Invalid records are dropped, not thrown. */
export async function getAllKaraokeTranscripts(): Promise<KaraokeTranscriptRecord[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(KARAOKE_TRANSCRIPTS_STORE, "readonly")
      .objectStore(KARAOKE_TRANSCRIPTS_STORE)
      .getAll();
    request.onsuccess = () =>
      resolve(
        (request.result as unknown[])
          .map(normalizedTranscriptRecord)
          .filter((record): record is KaraokeTranscriptRecord => record !== null),
      );
    request.onerror = () => reject(request.error);
  });
}

export async function getKaraokeTranscript(trackId: number): Promise<KaraokeTranscriptRecord | null> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(KARAOKE_TRANSCRIPTS_STORE, "readonly")
      .objectStore(KARAOKE_TRANSCRIPTS_STORE)
      .get(trackId);
    request.onsuccess = () => resolve(normalizedTranscriptRecord(request.result));
    request.onerror = () => reject(request.error);
  });
}

/** Update the user's global lyric nudge without changing model output or creation time. */
export async function setKaraokeSyncOffset(
  trackId: number,
  offsetMs: number,
): Promise<KaraokeTranscriptRecord | null> {
  const current = await getKaraokeTranscript(trackId);
  if (!current) return null;
  return saveKaraokeTranscript(trackId, {
    ...current,
    offsetMs: normalizeSyncOffsetMs(offsetMs),
  });
}

export async function deleteKaraokeTranscript(trackId: number): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(KARAOKE_TRANSCRIPTS_STORE, "readwrite")
      .objectStore(KARAOKE_TRANSCRIPTS_STORE)
      .delete(trackId);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

// ---------------------------------------------------------------------------
// Job & chunk checkpoint helpers
// ---------------------------------------------------------------------------

/** Create a new incomplete separation job. Returns the auto-generated id. */
export async function createJob(
  job: Omit<JobRecord, "id">,
): Promise<number> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(JOBS_STORE, "readwrite");
    const store = tx.objectStore(JOBS_STORE);
    const request = store.add(job);
    request.onsuccess = () => resolve(request.result as number);
    request.onerror = () => reject(request.error);
  });
}

/** Save a completed chunk result, keyed by "jobId:chunkIndex". */
export async function saveChunkResult(
  jobId: number,
  chunkIndex: number,
  data: Float32Array,
): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CHUNKS_STORE, "readwrite");
    const store = tx.objectStore(CHUNKS_STORE);
    const key = `${jobId}:${chunkIndex}`;
    const request = store.put(data, key);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

/** Read completion state without cloning every multi-megabyte chunk into memory. */
export async function getCompletedChunkIndices(
  jobId: number,
  totalChunks: number,
): Promise<Set<number>> {
  const db = await openDB();
  const completed = new Set<number>();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CHUNKS_STORE, "readonly");
    const store = tx.objectStore(CHUNKS_STORE);
    let pending = totalChunks;
    if (pending === 0) {
      resolve(completed);
      return;
    }
    for (let i = 0; i < totalChunks; i++) {
      const request = store.getKey(`${jobId}:${i}`);
      request.onsuccess = () => {
        if (request.result !== undefined) completed.add(i);
        pending--;
        if (pending === 0) resolve(completed);
      };
      request.onerror = () => reject(request.error);
    }
  });
}

/** Load one result so blending can remain constant-memory with respect to chunk count. */
export async function loadChunkResult(
  jobId: number,
  chunkIndex: number,
): Promise<Float32Array | null> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db
      .transaction(CHUNKS_STORE, "readonly")
      .objectStore(CHUNKS_STORE)
      .get(`${jobId}:${chunkIndex}`);
    request.onsuccess = () => resolve((request.result as Float32Array | undefined) ?? null);
    request.onerror = () => reject(request.error);
  });
}

/** Get a specific job by id. */
export async function getJob(jobId: number): Promise<JobRecord | null> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(JOBS_STORE, "readonly");
    const store = tx.objectStore(JOBS_STORE);
    const request = store.get(jobId);
    request.onsuccess = () => resolve((request.result as JobRecord) ?? null);
    request.onerror = () => reject(request.error);
  });
}

/** Get the most recent incomplete job, or null if none exist. */
export async function getIncompleteJob(): Promise<JobRecord | null> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(JOBS_STORE, "readonly");
    const store = tx.objectStore(JOBS_STORE);
    const request = store.getAll();
    request.onsuccess = () => {
      const jobs = request.result as JobRecord[];
      if (jobs.length === 0) {
        resolve(null);
        return;
      }
      // Return most recent by createdAt
      jobs.sort((a, b) => b.createdAt - a.createdAt);
      resolve(jobs[0] ?? null);
    };
    request.onerror = () => reject(request.error);
  });
}

/** Delete a job and all its chunk results. */
export async function deleteJob(jobId: number): Promise<void> {
  const db = await openDB();

  // Delete chunk results
  const chunkTx = db.transaction(CHUNKS_STORE, "readwrite");
  const chunkStore = chunkTx.objectStore(CHUNKS_STORE);
  // We need to iterate all keys to find those matching this jobId
  const cursorReq = chunkStore.openCursor();
  cursorReq.onsuccess = () => {
    const cursor = cursorReq.result;
    if (cursor) {
      const key = cursor.key as string;
      if (key.startsWith(`${jobId}:`)) {
        cursor.delete();
      }
      cursor.continue();
    }
  };
  await new Promise<void>((resolve, reject) => {
    chunkTx.oncomplete = () => resolve();
    chunkTx.onerror = () => reject(chunkTx.error);
  });

  // Delete job record
  const jobTx = db.transaction(JOBS_STORE, "readwrite");
  const jobStore = jobTx.objectStore(JOBS_STORE);
  jobStore.delete(jobId);
  await new Promise<void>((resolve, reject) => {
    jobTx.oncomplete = () => resolve();
    jobTx.onerror = () => reject(jobTx.error);
  });
}

/** Delete all jobs older than maxAgeMs. */
export async function deleteStaleJobs(maxAgeMs: number): Promise<void> {
  const db = await openDB();
  const cutoff = Date.now() - maxAgeMs;

  const tx = db.transaction(JOBS_STORE, "readonly");
  const store = tx.objectStore(JOBS_STORE);
  const request = store.getAll();
  const staleIds = await new Promise<number[]>((resolve, reject) => {
    request.onsuccess = () => {
      const jobs = request.result as JobRecord[];
      resolve(jobs.filter((j) => j.createdAt < cutoff).map((j) => j.id));
    };
    request.onerror = () => reject(request.error);
  });

  for (const id of staleIds) {
    await deleteJob(id);
  }
}
