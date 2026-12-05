const LEGACY_PRODUCTION_ORIGIN = "https://app.splitboy.com";
const CANONICAL_PRODUCTION_ORIGIN = "https://split.boy.dev";
const MIGRATION_PATH = "/origin-migration/";
const MIGRATED_KEY = "splitboy:app.splitboy.com-migrated:v1";
const IMPORTED_KEY = "splitboy:app.splitboy.com-imported:v1";

export type OriginMigrationMode = "source" | "target";

interface LocationLike {
  hostname: string;
  origin: string;
  pathname: string;
  search: string;
  hash: string;
}

interface DatabaseDefinition {
  name: string;
  version: number;
  stores: readonly StoreDefinition[];
}

interface StoreDefinition {
  name: string;
  keyPath?: string;
  autoIncrement?: boolean;
}

interface MigrationRecord {
  database: string;
  store: string;
  key: IDBValidKey;
  value: unknown;
}

interface MigrationMessage {
  type: string;
  requestId?: number;
  total?: number;
  completed?: number;
  record?: MigrationRecord;
  error?: string;
}

export interface MigrationInventory {
  total: number;
  histories: number;
  stems: number;
  resumableWork: number;
  modelCached: boolean;
}

export interface MigrationProgress extends MigrationInventory {
  completed: number;
  message: string;
}

const DATABASES: readonly DatabaseDefinition[] = [
  {
    name: "websplits",
    version: 3,
    stores: [
      { name: "tracks", keyPath: "id", autoIncrement: true },
      { name: "stems" },
      { name: "jobs", keyPath: "id", autoIncrement: true },
      { name: "chunk_results" },
      { name: "karaoke_transcripts", keyPath: "trackId" },
    ],
  },
  {
    name: "demucs-web",
    version: 1,
    stores: [{ name: "models" }],
  },
] as const;

function isLocalLegacyHost(hostname: string): boolean {
  return hostname === "app.splitboy.localhost";
}

function isLocalCanonicalHost(hostname: string): boolean {
  return hostname === "split.boy.localhost";
}

function canonicalOrigin(location: LocationLike): string {
  if (isLocalLegacyHost(location.hostname) || isLocalCanonicalHost(location.hostname)) {
    return location.origin.replace(location.hostname, "split.boy.localhost");
  }
  return CANONICAL_PRODUCTION_ORIGIN;
}

function legacyOrigin(location: LocationLike): string {
  if (isLocalLegacyHost(location.hostname) || isLocalCanonicalHost(location.hostname)) {
    return location.origin.replace(location.hostname, "app.splitboy.localhost");
  }
  return LEGACY_PRODUCTION_ORIGIN;
}

export function canonicalDestination(location: LocationLike): string {
  return `${canonicalOrigin(location)}${location.pathname}${location.search}${location.hash}`;
}

export function migrationTargetUrl(location: LocationLike): string {
  const returnPath = `${location.pathname}${location.search}${location.hash}`;
  const params = new URLSearchParams({
    from: legacyOrigin(location),
    return: returnPath,
  });
  return `${canonicalOrigin(location)}${MIGRATION_PATH}?${params}`;
}

export function getOriginMigrationMode(location: LocationLike): OriginMigrationMode | null {
  const legacy = location.hostname === "app.splitboy.com" || isLocalLegacyHost(location.hostname);
  const canonical = location.hostname === "split.boy.dev" || isLocalCanonicalHost(location.hostname);
  if (legacy && new URLSearchParams(location.search).get("native") !== "1") return "source";
  if (canonical && location.pathname === MIGRATION_PATH) return "target";
  return null;
}

export function wasOriginMigrated(): boolean {
  return localStorage.getItem(MIGRATED_KEY) === "1";
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function openDatabase(definition: DatabaseDefinition): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(definition.name, definition.version);
    request.onupgradeneeded = () => {
      const database = request.result;
      for (const store of definition.stores) {
        if (!database.objectStoreNames.contains(store.name)) {
          database.createObjectStore(store.name, {
            keyPath: store.keyPath,
            autoIncrement: store.autoIncrement,
          });
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error(`Could not open ${definition.name}`));
  });
}

async function existingDatabaseNames(): Promise<Set<string> | null> {
  const factory = indexedDB as IDBFactory & {
    databases?: () => Promise<Array<{ name?: string }>>;
  };
  if (!factory.databases) return null;
  const databases = await factory.databases();
  return new Set(databases.flatMap((database) => database.name ? [database.name] : []));
}

async function countStore(database: IDBDatabase, storeName: string): Promise<number> {
  if (!database.objectStoreNames.contains(storeName)) return 0;
  const transaction = database.transaction(storeName, "readonly");
  return requestResult(transaction.objectStore(storeName).count());
}

export async function inspectMigrationSource(): Promise<MigrationInventory> {
  const existing = await existingDatabaseNames();
  const counts = new Map<string, number>();
  for (const definition of DATABASES) {
    if (existing && !existing.has(definition.name)) continue;
    const database = await openDatabase(definition);
    try {
      for (const store of definition.stores) {
        counts.set(`${definition.name}/${store.name}`, await countStore(database, store.name));
      }
    } finally {
      database.close();
    }
  }
  const histories = counts.get("websplits/tracks") ?? 0;
  const stems = counts.get("websplits/stems") ?? 0;
  const jobs = counts.get("websplits/jobs") ?? 0;
  const chunks = counts.get("websplits/chunk_results") ?? 0;
  const transcripts = counts.get("websplits/karaoke_transcripts") ?? 0;
  const models = counts.get("demucs-web/models") ?? 0;
  const localValues = Object.keys(localStorage).filter((key) => key !== MIGRATED_KEY).length;
  return {
    total: histories + stems + jobs + chunks + transcripts + models + localValues,
    histories,
    stems,
    resumableWork: jobs + chunks,
    modelCached: models > 0,
  };
}

async function getStoreKeys(database: IDBDatabase, storeName: string): Promise<IDBValidKey[]> {
  if (!database.objectStoreNames.contains(storeName)) return [];
  const transaction = database.transaction(storeName, "readonly");
  return requestResult(transaction.objectStore(storeName).getAllKeys());
}

async function getStoreValue(
  database: IDBDatabase,
  storeName: string,
  key: IDBValidKey,
): Promise<unknown> {
  const transaction = database.transaction(storeName, "readonly");
  return requestResult(transaction.objectStore(storeName).get(key));
}

async function forEachMigrationRecord(
  send: (record: MigrationRecord) => Promise<void>,
): Promise<void> {
  const existing = await existingDatabaseNames();
  for (const definition of DATABASES) {
    if (existing && !existing.has(definition.name)) continue;
    const database = await openDatabase(definition);
    try {
      for (const store of definition.stores) {
        const keys = await getStoreKeys(database, store.name);
        for (const key of keys) {
          const value = await getStoreValue(database, store.name, key);
          await send({ database: definition.name, store: store.name, key, value });
        }
      }
    } finally {
      database.close();
    }
  }
  for (const key of Object.keys(localStorage)) {
    if (key === MIGRATED_KEY) continue;
    await send({ database: "localStorage", store: "values", key, value: localStorage.getItem(key) });
  }
}

function transferableBuffers(value: unknown, found = new Set<ArrayBuffer>()): Transferable[] {
  if (value instanceof ArrayBuffer) {
    found.add(value);
  } else if (ArrayBuffer.isView(value)) {
    found.add(value.buffer as ArrayBuffer);
  } else if (Array.isArray(value)) {
    for (const child of value) transferableBuffers(child, found);
  } else if (value && typeof value === "object" && !(value instanceof Blob)) {
    for (const child of Object.values(value)) transferableBuffers(child, found);
  }
  return [...found];
}

function waitForTargetReady(target: Window, targetOrigin: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", listener);
      reject(new Error("The new split.boy.dev window did not answer. Allow popups and try again."));
    }, 15_000);
    const listener = (event: MessageEvent<MigrationMessage>) => {
      if (event.origin !== targetOrigin || event.source !== target || event.data.type !== "splitboy:migration-ready") return;
      window.clearTimeout(timeout);
      window.removeEventListener("message", listener);
      resolve();
    };
    window.addEventListener("message", listener);
  });
}

function createTargetRequest(target: Window, targetOrigin: string) {
  let nextRequestId = 1;
  return (message: MigrationMessage, transfer: Transferable[] = []): Promise<MigrationMessage> =>
    new Promise((resolve, reject) => {
      const requestId = nextRequestId++;
      const timeout = window.setTimeout(() => {
        window.removeEventListener("message", listener);
        reject(new Error("The local migration paused before it finished. Your old data is unchanged."));
      }, 120_000);
      const listener = (event: MessageEvent<MigrationMessage>) => {
        if (event.origin !== targetOrigin || event.source !== target || event.data.requestId !== requestId) return;
        window.clearTimeout(timeout);
        window.removeEventListener("message", listener);
        if (event.data.type === "splitboy:migration-error") {
          reject(new Error(event.data.error ?? "The new origin could not save a record"));
        } else {
          resolve(event.data);
        }
      };
      window.addEventListener("message", listener);
      target.postMessage({ ...message, requestId }, targetOrigin, transfer);
    });
}

export async function migrateToCanonicalOrigin(
  inventory: MigrationInventory,
  onProgress: (progress: MigrationProgress) => void,
): Promise<void> {
  const targetOrigin = canonicalOrigin(window.location);
  const target = window.open(migrationTargetUrl(window.location), "splitboy-origin-migration", "popup,width=520,height=700");
  if (!target) throw new Error("Allow the split.boy.dev popup, then try again.");
  await waitForTargetReady(target, targetOrigin);
  const request = createTargetRequest(target, targetOrigin);
  await request({ type: "splitboy:migration-start", total: inventory.total });
  let completed = 0;
  await forEachMigrationRecord(async (record) => {
    await request(
      { type: "splitboy:migration-record", record, completed, total: inventory.total },
      transferableBuffers(record.value),
    );
    completed += 1;
    onProgress({ ...inventory, completed, message: `Moving local item ${completed} of ${inventory.total}` });
  });
  await request({ type: "splitboy:migration-finish", completed, total: inventory.total });
  localStorage.setItem(MIGRATED_KEY, "1");
  target.postMessage({ type: "splitboy:migration-confirmed" }, targetOrigin);
  window.location.replace(canonicalDestination(window.location));
}

function sameTrack(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  return left.fileName === right.fileName && left.createdAt === right.createdAt && left.stemMode === right.stemMode;
}

async function putWithMappedId(
  database: IDBDatabase,
  storeName: "tracks" | "jobs",
  key: IDBValidKey,
  value: unknown,
  mapping: Map<string, IDBValidKey>,
): Promise<void> {
  if (!value || typeof value !== "object") throw new Error(`Invalid ${storeName} record`);
  const transaction = database.transaction(storeName, "readwrite");
  const store = transaction.objectStore(storeName);
  const existing = await requestResult(store.get(key));
  let mappedKey = key;
  if (existing && sameTrack(existing as Record<string, unknown>, value as Record<string, unknown>)) {
    mappedKey = key;
  } else if (existing) {
    const copy = { ...(value as Record<string, unknown>) };
    delete copy.id;
    mappedKey = await requestResult(store.add(copy));
  } else {
    await requestResult(store.put(value));
  }
  await transactionDone(transaction);
  mapping.set(String(key), mappedKey);
}

function remapCompoundKey(key: IDBValidKey, mapping: Map<string, IDBValidKey>): IDBValidKey {
  if (typeof key !== "string") return key;
  const delimiter = key.indexOf(":");
  if (delimiter === -1) return key;
  const oldId = key.slice(0, delimiter);
  const mapped = mapping.get(oldId);
  return mapped === undefined ? key : `${mapped}${key.slice(delimiter)}`;
}

async function importRecord(
  record: MigrationRecord,
  trackIds: Map<string, IDBValidKey>,
  jobIds: Map<string, IDBValidKey>,
): Promise<void> {
  if (record.database === "localStorage") {
    if (typeof record.key === "string" && typeof record.value === "string") localStorage.setItem(record.key, record.value);
    return;
  }
  const definition = DATABASES.find((candidate) => candidate.name === record.database);
  const storeDefinition = definition?.stores.find((candidate) => candidate.name === record.store);
  if (!definition || !storeDefinition) throw new Error("The old origin sent an unknown storage record");
  const database = await openDatabase(definition);
  try {
    if (record.database === "websplits" && record.store === "tracks") {
      await putWithMappedId(database, "tracks", record.key, record.value, trackIds);
      return;
    }
    if (record.database === "websplits" && record.store === "jobs") {
      await putWithMappedId(database, "jobs", record.key, record.value, jobIds);
      return;
    }
    if (record.database === "websplits" && record.store === "karaoke_transcripts") {
      if (!record.value || typeof record.value !== "object") {
        throw new Error("Invalid karaoke transcript record");
      }
      const mappedTrackId = trackIds.get(String(record.key)) ?? record.key;
      const transaction = database.transaction(record.store, "readwrite");
      transaction.objectStore(record.store).put({
        ...(record.value as Record<string, unknown>),
        trackId: mappedTrackId,
      });
      await transactionDone(transaction);
      return;
    }
    const key = record.store === "stems"
      ? remapCompoundKey(record.key, trackIds)
      : record.store === "chunk_results"
        ? remapCompoundKey(record.key, jobIds)
        : record.key;
    const transaction = database.transaction(record.store, "readwrite");
    transaction.objectStore(record.store).put(record.value, key);
    await transactionDone(transaction);
  } finally {
    database.close();
  }
}

export function runMigrationTarget(onProgress: (progress: string) => void): () => void {
  const params = new URLSearchParams(window.location.search);
  const sourceOrigin = params.get("from");
  const expectedSource = legacyOrigin(window.location);
  const opener = window.opener as Window | null;
  if (!opener || sourceOrigin !== expectedSource) {
    onProgress("Open app.splitboy.com to start a verified local migration.");
    return () => undefined;
  }
  const trackIds = new Map<string, IDBValidKey>();
  const jobIds = new Map<string, IDBValidKey>();
  let completed = 0;
  let queue = Promise.resolve();
  const listener = (event: MessageEvent<MigrationMessage>) => {
    if (event.origin !== sourceOrigin || event.source !== opener) return;
    const message = event.data;
    if (message.type === "splitboy:migration-confirmed") {
      window.close();
      return;
    }
    queue = queue.then(async () => {
      try {
        if (message.type === "splitboy:migration-start") {
          trackIds.clear();
          jobIds.clear();
          completed = 0;
          onProgress(`Receiving ${message.total ?? 0} local items…`);
        } else if (message.type === "splitboy:migration-record" && message.record) {
          await importRecord(message.record, trackIds, jobIds);
          completed += 1;
          onProgress(`Saved local item ${completed} of ${message.total ?? completed}`);
        } else if (message.type === "splitboy:migration-finish") {
          localStorage.setItem(IMPORTED_KEY, new Date().toISOString());
          onProgress("Migration complete. Opening split.boy.dev…");
        } else {
          return;
        }
        opener.postMessage({ type: "splitboy:migration-ack", requestId: message.requestId }, sourceOrigin);
      } catch (error) {
        opener.postMessage({
          type: "splitboy:migration-error",
          requestId: message.requestId,
          error: error instanceof Error ? error.message : "Could not save local data",
        }, sourceOrigin);
      }
    });
  };
  window.addEventListener("message", listener);
  opener.postMessage({ type: "splitboy:migration-ready" }, sourceOrigin);
  onProgress("Secure local bridge connected.");
  return () => window.removeEventListener("message", listener);
}
