export const EXPORT_FUNCTION_NAME = "private-storage-export";
export const EXPORT_STARTED_AT = "2026-12-28T11:20:00.000Z";
export const EXPORT_EXPIRES_AT = "2026-12-28T14:20:00.000Z";
export const SIGNED_URL_TTL_SECONDS = 600;
export const MAX_BATCH_LIMIT = 50;
export const MAX_DOWNLOAD_BYTES = 2300 * 1024 * 1024;

export const EXPORT_BUCKETS = [
  "admin-reports",
  "cinematic-ads-v5",
  "cinematic-v3",
  "cpe-enhanced",
  "genesis-vault",
  "merchant-feeds",
  "pcie-v2-creatives",
  "product-media",
] as const;

export type ExportBucket = typeof EXPORT_BUCKETS[number];

export type ExportObject = {
  bucket: string;
  path: string;
  id: string;
  size_bytes: number;
  etag: string | null;
  hash_algorithm: "MD5" | null;
  hash_value: string | null;
  content_type: string | null;
  updated_at: string | null;
};

export type StorageListEntry = {
  id: string | null;
  name: string;
  updated_at: string | null;
  metadata?: Record<string, unknown> | null;
};

export class ExportError extends Error {
  constructor(public code: string, public status = 500) {
    super(code);
    this.name = "ExportError";
  }
}

export function isExportExpired(now = new Date()): boolean {
  return now.getTime() >= Date.parse(EXPORT_EXPIRES_AT);
}

export function isAllowedBucket(bucket: string): bucket is ExportBucket {
  return (EXPORT_BUCKETS as readonly string[]).includes(bucket);
}

/** Reject paths that cannot be represented safely as a Windows relative path. */
export function assertSafeRelativePath(path: string): void {
  if (
    !path || path.length > 1024 || path.startsWith("/") ||
    path.includes("\\") || path.includes("\0") || path.includes(":")
  ) {
    throw new ExportError("unsafe_object_path", 422);
  }
  const segments = path.split("/");
  for (const segment of segments) {
    if (
      !segment || segment === "." || segment === ".." ||
      /[\u0000-\u001f<>:"|?*]/.test(segment) ||
      /^[. ]|[. ]$/.test(segment) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)
    ) {
      throw new ExportError("unsafe_object_path", 422);
    }
  }
}

export function normalizeEtag(value: unknown): {
  etag: string | null;
  hash_algorithm: "MD5" | null;
  hash_value: string | null;
} {
  if (typeof value !== "string" || value.length === 0) {
    return { etag: null, hash_algorithm: null, hash_value: null };
  }
  const etag = value;
  const unquoted = value.replace(/^W\//i, "").replace(/^"|"$/g, "");
  // A simple 32-hex ETag is the storage provider's MD5 form. Multipart or
  // otherwise opaque ETags are retained for change detection, not as hashes.
  if (/^[0-9a-f]{32}$/i.test(unquoted)) {
    return { etag, hash_algorithm: "MD5", hash_value: unquoted.toLowerCase() };
  }
  return { etag, hash_algorithm: null, hash_value: null };
}

export function toExportObject(
  bucket: string,
  path: string,
  entry: StorageListEntry,
): ExportObject {
  assertSafeRelativePath(path);
  if (!entry.id) throw new ExportError("missing_object_id", 502);
  const metadata = entry.metadata ?? {};
  const rawSize = metadata.size;
  const size = typeof rawSize === "number" ? rawSize : Number(rawSize);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new ExportError("missing_object_size", 502);
  }
  const hash = normalizeEtag(metadata.eTag ?? metadata.etag);
  return {
    bucket,
    path,
    id: entry.id,
    size_bytes: size,
    ...hash,
    content_type: typeof metadata.mimetype === "string" ? metadata.mimetype : null,
    updated_at: entry.updated_at ?? null,
  };
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareExportObjects(a: ExportObject, b: ExportObject): number {
  return compareStrings(a.bucket, b.bucket) || compareStrings(a.path, b.path) || compareStrings(a.id, b.id);
}

export function sortExportObjects(objects: ExportObject[]): ExportObject[] {
  return [...objects].sort(compareExportObjects);
}

export function selectBatch(
  objects: ExportObject[],
  after?: string,
  afterId?: string,
  limit = 25,
): {
  files: ExportObject[];
  next_cursor: { path: string; id: string } | null;
  done: boolean;
} {
  const sorted = sortExportObjects(objects);
  const remaining = after
    ? sorted.filter((object) =>
      object.path > after || (object.path === after && object.id > (afterId ?? ""))
    )
    : sorted;
  const files = remaining.slice(0, limit);
  const done = remaining.length <= files.length;
  const last = files.at(-1);
  return {
    files,
    next_cursor: !done && last ? { path: last.path, id: last.id } : null,
    done,
  };
}

export function sumBytes(objects: Pick<ExportObject, "size_bytes">[]): number {
  return objects.reduce((total, object) => total + object.size_bytes, 0);
}

export function isWithinDownloadBudget(
  alreadyIssued: number,
  nextBatch: number,
): boolean {
  return alreadyIssued >= 0 && nextBatch >= 0 &&
    alreadyIssued + nextBatch <= MAX_DOWNLOAD_BYTES;
}

export type ManifestChange = {
  type: "added" | "removed" | "updated";
  bucket: string;
  path: string;
};

function objectKey(object: Pick<ExportObject, "bucket" | "path">): string {
  return `${object.bucket}\u0000${object.path}`;
}

function sameVersion(a: ExportObject, b: ExportObject): boolean {
  return a.id === b.id && a.size_bytes === b.size_bytes &&
    a.etag === b.etag && a.updated_at === b.updated_at &&
    a.content_type === b.content_type;
}

export function compareManifests(
  before: ExportObject[],
  after: ExportObject[],
): ManifestChange[] {
  const beforeMap = new Map(before.map((object) => [objectKey(object), object]));
  const afterMap = new Map(after.map((object) => [objectKey(object), object]));
  const changes: ManifestChange[] = [];
  for (const [key, object] of afterMap) {
    const previous = beforeMap.get(key);
    if (!previous) changes.push({ type: "added", bucket: object.bucket, path: object.path });
    else if (!sameVersion(previous, object)) {
      changes.push({ type: "updated", bucket: object.bucket, path: object.path });
    }
  }
  for (const [key, object] of beforeMap) {
    if (!afterMap.has(key)) {
      changes.push({ type: "removed", bucket: object.bucket, path: object.path });
    }
  }
  return changes.sort((a, b) =>
    compareStrings(a.bucket, b.bucket) || compareStrings(a.path, b.path) || compareStrings(a.type, b.type)
  );
}
