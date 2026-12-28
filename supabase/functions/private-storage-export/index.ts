import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import { z } from "https://esm.sh/zod@3.23.8";
import {
  EXPORT_BUCKETS,
  EXPORT_EXPIRES_AT,
  EXPORT_FUNCTION_NAME,
  EXPORT_STARTED_AT,
  ExportError,
  MAX_BATCH_LIMIT,
  MAX_DOWNLOAD_BYTES,
  SIGNED_URL_TTL_SECONDS,
  assertSafeRelativePath,
  isAllowedBucket,
  isExportExpired,
  isWithinDownloadBudget,
  selectBatch,
  sortExportObjects,
  sumBytes,
  toExportObject,
  type ExportObject,
  type StorageListEntry,
} from "./export-core.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const ADMIN_USER_ID = "1b97d610-98c8-46c0-b363-63ef6495fa8a";
const AUTH_TIMEOUT_MS = 6_000;
const MAX_BODY_BYTES = 16 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 60;

// This is an intentionally small, per-isolate limit. Lovable Cloud has no
// standard distributed rate-limit primitive; the approved export is sequential
// and additionally bounded by the server-side signed-byte budget below.
const requestWindows = new Map<string, { started: number; count: number }>();
let serviceClient: ReturnType<typeof createClient> | null = null;

const BodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("summary") }).strict(),
  z.object({ action: z.literal("manifest") }).strict(),
  z.object({
    action: z.literal("batch"),
    bucket: z.enum(EXPORT_BUCKETS),
    after: z.string().max(1024).optional(),
    after_id: z.string().max(128).optional(),
    limit: z.number().int().min(1).max(MAX_BATCH_LIMIT).optional().default(25),
  }).strict(),
]);

type Body = z.infer<typeof BodySchema>;
type AuditOutcome = "allowed" | "unauthorized" | "forbidden" | "error";

function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Vary": "Authorization",
      ...extraHeaders,
    },
  });
}

function getServiceClient() {
  if (!SUPABASE_URL || !SERVICE_KEY) throw new ExportError("server_not_configured", 503);
  if (!serviceClient) {
    serviceClient = createClient(SUPABASE_URL, SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return serviceClient;
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("auth_timeout")), milliseconds)),
  ]);
}

function requestId(req: Request): string {
  return req.headers.get("x-request-id") ?? req.headers.get("cf-ray") ?? crypto.randomUUID();
}

async function writeAudit(
  req: Request,
  details: {
    outcome: AuditOutcome;
    status: number;
    reason: string;
    userId?: string | null;
    metadata?: Record<string, unknown>;
    durationMs: number;
  },
): Promise<boolean> {
  try {
    const { error } = await getServiceClient().from("admin_guard_audit_log").insert({
      function_name: EXPORT_FUNCTION_NAME,
      method: req.method,
      path: new URL(req.url).pathname,
      auth_mode: "admin_jwt",
      user_id: details.userId ?? null,
      user_email: null,
      outcome: details.outcome,
      status_code: details.status,
      reason: details.reason,
      ip: null,
      user_agent: null,
      request_id: requestId(req),
      duration_ms: details.durationMs,
      metadata: details.metadata ?? {},
    });
    if (error) console.error("[private-storage-export] audit insert failed");
    return !error;
  } catch {
    console.error("[private-storage-export] audit insert failed");
    return false;
  }
}

async function authenticate(req: Request): Promise<
  { userId: string } | { response: Response; reason: string; outcome: AuditOutcome }
> {
  const authorization = req.headers.get("Authorization") ?? "";
  if (!authorization.toLowerCase().startsWith("bearer ")) {
    return { response: json({ ok: false, error: "unauthorized" }, 401), reason: "missing_bearer", outcome: "unauthorized" };
  }
  const token = authorization.slice(7).trim();
  if (!token) {
    return { response: json({ ok: false, error: "unauthorized" }, 401), reason: "missing_bearer", outcome: "unauthorized" };
  }
  try {
    const userClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await withTimeout(userClient.auth.getClaims(token), AUTH_TIMEOUT_MS);
    if (error || !data?.claims?.sub) {
      return { response: json({ ok: false, error: "unauthorized" }, 401), reason: "invalid_jwt", outcome: "unauthorized" };
    }
    if (data.claims.sub !== ADMIN_USER_ID) {
      return { response: json({ ok: false, error: "forbidden" }, 403), reason: "account_not_allowlisted", outcome: "forbidden" };
    }
    const { data: isAdmin, error: roleError } = await getServiceClient().rpc("has_role", {
      _user_id: data.claims.sub,
      _role: "admin",
    });
    if (roleError) {
      return { response: json({ ok: false, error: "authorization_unavailable" }, 503), reason: "role_lookup_failed", outcome: "error" };
    }
    if (isAdmin !== true) {
      return { response: json({ ok: false, error: "forbidden" }, 403), reason: "not_admin", outcome: "forbidden" };
    }
    return { userId: data.claims.sub };
  } catch (error) {
    const reason = error instanceof Error && error.message === "auth_timeout" ? "auth_timeout" : "auth_unavailable";
    return { response: json({ ok: false, error: reason }, 503), reason, outcome: "error" };
  }
}

function checkRateLimit(userId: string): { allowed: boolean; retryAfter: number } {
  const now = Date.now();
  const current = requestWindows.get(userId);
  if (!current || now - current.started >= RATE_WINDOW_MS) {
    requestWindows.set(userId, { started: now, count: 1 });
    return { allowed: true, retryAfter: 0 };
  }
  if (current.count >= RATE_LIMIT) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - current.started)) / 1000)) };
  }
  current.count += 1;
  return { allowed: true, retryAfter: 0 };
}

async function assertPrivateBuckets(): Promise<void> {
  const { data, error } = await getServiceClient().storage.listBuckets();
  if (error) throw new ExportError("bucket_lookup_failed", 502);
  const buckets = new Map((data ?? []).map((bucket) => [bucket.name, bucket]));
  for (const name of EXPORT_BUCKETS) {
    const bucket = buckets.get(name);
    if (!bucket || bucket.public) throw new ExportError("bucket_configuration_changed", 503);
  }
}

async function listFolder(bucket: string, prefix: string, depth: number): Promise<ExportObject[]> {
  if (depth > 32) throw new ExportError("unsafe_object_path", 422);
  const output: ExportObject[] = [];
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const { data, error } = await getServiceClient().storage.from(bucket).list(prefix, {
      limit: pageSize,
      offset,
      sortBy: { column: "name", order: "asc" },
    });
    if (error) throw new ExportError("storage_list_failed", 502);
    const entries = (data ?? []) as StorageListEntry[];
    for (const entry of entries) {
      if (!entry.name || entry.name.includes("/") || entry.name.includes("\\")) {
        throw new ExportError("unsafe_object_path", 422);
      }
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      assertSafeRelativePath(path);
      if (entry.id === null) {
        output.push(...await listFolder(bucket, path, depth + 1));
      } else {
        output.push(toExportObject(bucket, path, entry));
      }
    }
    if (entries.length < pageSize) break;
    offset += entries.length;
  }
  return output;
}

async function listBucket(bucket: string): Promise<ExportObject[]> {
  return sortExportObjects(await listFolder(bucket, "", 0));
}

async function collectManifest(): Promise<ExportObject[]> {
  await assertPrivateBuckets();
  const all: ExportObject[] = [];
  for (const bucket of EXPORT_BUCKETS) all.push(...await listBucket(bucket));
  return sortExportObjects(all);
}

async function issuedBytes(): Promise<number> {
  const { data, error } = await getServiceClient()
    .from("admin_guard_audit_log")
    .select("metadata")
    .eq("function_name", EXPORT_FUNCTION_NAME)
    .eq("user_id", ADMIN_USER_ID)
    .eq("reason", "batch_reserved")
    .gte("created_at", EXPORT_STARTED_AT);
  if (error) throw new ExportError("budget_lookup_failed", 503);
  return (data ?? []).reduce((total, row) => {
    const value = (row.metadata as Record<string, unknown> | null)?.bytes_issued;
    const bytes = typeof value === "number" ? value : Number(value ?? 0);
    return total + (Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0);
  }, 0);
}

async function parseBody(req: Request): Promise<Body> {
  const contentLength = Number(req.headers.get("content-length") ?? 0);
  if (contentLength > MAX_BODY_BYTES) throw new ExportError("request_too_large", 413);
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new ExportError("invalid_json", 400);
  }
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) throw new ExportError("invalid_request", 400);
  if (parsed.data.action === "batch" && parsed.data.after) {
    assertSafeRelativePath(parsed.data.after);
  }
  return parsed.data;
}

function summarize(objects: ExportObject[]) {
  const buckets = EXPORT_BUCKETS.map((bucket) => {
    const entries = objects.filter((object) => object.bucket === bucket);
    return { bucket, object_count: entries.length, total_bytes: sumBytes(entries) };
  });
  return { buckets, total_objects: objects.length, total_bytes: sumBytes(objects) };
}

export async function handler(req: Request): Promise<Response> {
  const started = Date.now();
  const traceId = crypto.randomUUID();
  const finish = async (
    response: Response,
    outcome: AuditOutcome,
    reason: string,
    userId: string | null = null,
    metadata: Record<string, unknown> = {},
  ): Promise<Response> => {
    const audited = await writeAudit(req, {
      outcome,
      status: response.status,
      reason,
      userId,
      metadata,
      durationMs: Date.now() - started,
    });
    if (!audited && response.status < 400) {
      return json({ ok: false, error: "audit_unavailable", traceId }, 503);
    }
    return response;
  };

  if (isExportExpired()) {
    return json({ ok: false, error: "export_expired", expires_at: EXPORT_EXPIRES_AT, traceId }, 410);
  }
  if (req.method === "OPTIONS") return new Response("ok", { headers: { ...corsHeaders, "Cache-Control": "no-store" } });
  if (req.method !== "POST") {
    return json({ ok: false, error: "method_not_allowed", traceId }, 405, { Allow: "POST, OPTIONS" });
  }

  const auth = await authenticate(req);
  if ("response" in auth) {
    return finish(auth.response, auth.outcome, auth.reason);
  }
  const userId = auth.userId;
  const rate = checkRateLimit(userId);
  if (!rate.allowed) {
    return finish(
      json({ ok: false, error: "rate_limited", traceId }, 429, { "Retry-After": String(rate.retryAfter) }),
      "error",
      "rate_limited",
      userId,
    );
  }

  try {
    const body = await parseBody(req);
    if (body.action === "summary" || body.action === "manifest") {
      const objects = await collectManifest();
      const summary = summarize(objects);
      if (body.action === "summary") {
        return finish(
          json({ ok: true, ...summary, expires_at: EXPORT_EXPIRES_AT }),
          "allowed",
          "summary",
          userId,
          { action: "summary", object_count: objects.length, total_bytes: summary.total_bytes },
        );
      }
      return finish(
        json({ ok: true, ...summary, objects, generated_at: new Date().toISOString(), expires_at: EXPORT_EXPIRES_AT }),
        "allowed",
        "manifest",
        userId,
        { action: "manifest", object_count: objects.length, total_bytes: summary.total_bytes },
      );
    }

    if (!isAllowedBucket(body.bucket)) throw new ExportError("invalid_bucket", 400);
    await assertPrivateBuckets();
    const objects = await listBucket(body.bucket);
    const batch = selectBatch(objects, body.after, body.after_id, body.limit);
    const bytes = sumBytes(batch.files);
    const alreadyIssued = await issuedBytes();
    if (!isWithinDownloadBudget(alreadyIssued, bytes)) {
      return finish(
        json({ ok: false, error: "download_budget_exceeded", limit_bytes: MAX_DOWNLOAD_BYTES, traceId }, 429),
        "error",
        "download_budget_exceeded",
        userId,
        { action: "batch", bucket: body.bucket, requested_bytes: bytes },
      );
    }

    // Reserve the bytes before signing. The PowerShell client is sequential;
    // this audit reservation makes retries conservative and keeps the server
    // side of the 2300 MiB ceiling independent of the client.
    if (bytes > 0) {
      const reserved = await writeAudit(req, {
        outcome: "allowed",
        status: 200,
        reason: "batch_reserved",
        userId,
        durationMs: Date.now() - started,
        metadata: { action: "batch", bucket: body.bucket, object_count: batch.files.length, bytes_issued: bytes },
      });
      if (!reserved) return json({ ok: false, error: "audit_unavailable", traceId }, 503);
    }

    const { data: signed, error: signError } = await getServiceClient().storage
      .from(body.bucket)
      .createSignedUrls(batch.files.map((file) => file.path), SIGNED_URL_TTL_SECONDS);
    if (signError || !signed) throw new ExportError("signing_failed", 502);
    const signedByPath = new Map(signed.map((item) => [item.path, item.signedUrl]));
    const files = batch.files.map((file) => {
      const signedUrl = signedByPath.get(file.path);
      if (!signedUrl) throw new ExportError("signing_failed", 502);
      return { ...file, signed_url: signedUrl, signed_url_expires_in: SIGNED_URL_TTL_SECONDS };
    });

    const response = json({
      ok: true,
      bucket: body.bucket,
      files,
      next_cursor: batch.next_cursor,
      done: batch.done,
      expires_at: EXPORT_EXPIRES_AT,
    });
    // A non-empty batch already has its single audit reservation. Empty
    // batches still need one request record.
    return bytes > 0 ? response : finish(response, "allowed", "batch", userId, {
      action: "batch",
      bucket: body.bucket,
      object_count: 0,
      bytes_issued: 0,
    });
  } catch (error) {
    const code = error instanceof ExportError ? error.code : "export_failed";
    const status = error instanceof ExportError ? error.status : 500;
    if (!(error instanceof ExportError)) console.error("[private-storage-export] request failed");
    return finish(json({ ok: false, error: code, traceId }, status), "error", code, userId);
  }
}

if (import.meta.main) Deno.serve(handler);
