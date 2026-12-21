import { createClient } from "npm:@supabase/supabase-js@2.120.1";

const table = "comic_vault_shared_state";
const sessions = "comic_vault_device_sessions";
const bucket = "comic-vault-shared-files";
const storageTag = "cv-cloud-asset-v1";
const maxChunk = 4 * 1024 * 1024;
const projectUrl = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const supabase = createClient(projectUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, apikey, x-comic-access, authorization",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
type Role = "viewer" | "editor";
const utf8 = new TextEncoder();
const hex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), (x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (value: string) => hex(await crypto.subtle.digest("SHA-256", utf8.encode(value)));
function equal(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}
function passwords() {
  const editor = Deno.env.get("COMIC_VAULT_EDITOR_PASSWORD");
  const viewer = Deno.env.get("COMIC_VAULT_VIEWER_PASSWORD");
  if (!editor || !viewer || editor === viewer) return null;
  return { editor, viewer };
}
async function signature(message: string, secrets: { editor: string; viewer: string }) {
  const seed = await crypto.subtle.digest("SHA-256", utf8.encode(serviceKey + "\0" + secrets.editor + "\0" + secrets.viewer));
  const key = await crypto.subtle.importKey("raw", seed, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, utf8.encode(message)));
}
async function mint(role: Role, secrets: { editor: string; viewer: string }) {
  const token = "cv1." + hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const { error } = await supabase.from(sessions).insert({
    token_hash: await sha(token), role,
    password_version: await signature("comic-vault-device-session-v1", secrets),
  });
  if (error) throw error;
  return { token, role };
}
async function authorize(req: Request): Promise<Role | null> {
  const secrets = passwords(), token = req.headers.get("x-comic-access") || "";
  if (!secrets || !/^cv1\.[a-f0-9]{64}$/.test(token)) return null;
  const { data, error } = await supabase.from(sessions).select("role,password_version").eq("token_hash", await sha(token)).maybeSingle();
  if (error) throw error;
  if (!data || !["viewer", "editor"].includes(data.role)) return null;
  if (!equal(data.password_version, await signature("comic-vault-device-session-v1", secrets))) return null;
  return data.role as Role;
}
async function unlock(req: Request) {
  const secrets = passwords();
  if (!secrets) return json({ error: "Unable to unlock. Try again." }, 503);
  const length = Number(req.headers.get("content-length") || 0);
  if (length > 4096) return json({ error: "Incorrect password." }, 400);
  const { password } = await req.json();
  if (typeof password !== "string" || !password || password.length > 1024) return json({ error: "Incorrect password." }, 401);
  const rawIp = req.headers.get("cf-connecting-ip") || req.headers.get("x-real-ip") || req.headers.get("x-forwarded-for")?.split(",")[0] || "unknown";
  const ipKey = "ip:" + await sha(serviceKey + "|" + rawIp);
  const results = await Promise.all([
    supabase.rpc("comic_vault_record_unlock_attempt", { p_key: ipKey, p_limit: 10 }),
    supabase.rpc("comic_vault_record_unlock_attempt", { p_key: "global", p_limit: 120 }),
  ]);
  if (results.some(r => r.error)) return json({ error: "Unable to verify the password. Try again." }, 503);
  if (results.some(r => r.data !== true)) return json({ error: "Too many attempts. Try again in 15 minutes." }, 429);
  const digest = await sha(password);
  if (equal(digest, await sha(secrets.editor))) return json(await mint("editor", secrets));
  if (equal(digest, await sha(secrets.viewer))) return json(await mint("viewer", secrets));
  return json({ error: "Incorrect password." }, 401);
}
function validPath(path: unknown): path is string {
  return typeof path === "string" && /^shared\/[0-9a-f-]{36}\/[0-9]{1,6}$/.test(path);
}
function referenced(value: unknown, result = new Set<string>()): Set<string> {
  if (!value || typeof value !== "object") return result;
  if (Array.isArray(value)) { value.forEach(v => referenced(v, result)); return result; }
  const obj = value as Record<string, unknown>;
  if (obj.__cvCloud === storageTag) {
    if (!Array.isArray(obj.paths) || !obj.paths.every(validPath)) throw new Error("Invalid asset path");
    for (const path of obj.paths as string[]) result.add(path);
    return result;
  }
  Object.values(obj).forEach(v => referenced(v, result)); return result;
}
// Project notes are editor-only. Never include them in viewer responses or
// use private note references to authorize a viewer's file download.
function viewerSnapshot(snapshot: { characters: unknown[]; comics: Record<string, unknown>[] }) {
  return {
    characters: snapshot.characters,
    comics: snapshot.comics.map(({ notes: _privateNotes, ...comic }) => comic),
  };
}
async function getState() {
  const { data, error } = await supabase.from(table).select("revision,snapshot").eq("id", true).single();
  if (error) throw error; return data;
}
// Frame editor state is editor-only and separate from the Comic Library.
// Its artwork uses a separate path namespace inside the existing private bucket.
const frameTable = "comic_frame_project";
const frameTag = "comic-frame-asset-v1";
function validFramePath(path: unknown): path is string {
  return typeof path === "string" && /^frame\/[a-f0-9-]{36}\/[0-9]{1,6}$/.test(path);
}
function frameReferenced(value: unknown, result = new Set<string>()): Set<string> {
  if (!value || typeof value !== "object") return result;
  if (Array.isArray(value)) { value.forEach(item => frameReferenced(item, result)); return result; }
  const obj = value as Record<string, unknown>;
  if (obj.__frameCloud === frameTag) {
    const paths = obj.paths;
    const size = obj.size;
    if (!Array.isArray(paths) || !paths.length || !paths.every(validFramePath) ||
        typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 ||
        paths.length !== Math.ceil(size / maxChunk) ||
        typeof obj.type !== "string" || obj.type.length > 128) throw new Error("Invalid frame asset");
    const prefix = paths[0].slice(0, paths[0].lastIndexOf("/"));
    if (paths.some((path, index) => path !== prefix + "/" + index)) throw new Error("Invalid frame chunk order");
    paths.forEach(path => result.add(path));
    return result;
  }
  // Source image data must be stored as private file references, not in JSON.
  if (typeof obj.src === "string" && /^(data:|blob:)/i.test(obj.src)) throw new Error("Frame asset not uploaded");
  Object.values(obj).forEach(item => frameReferenced(item, result));
  return result;
}
async function frameOperation(req: Request, url: URL, action: string): Promise<Response> {
  if (action === "frame-state" && req.method === "GET") {
    const { data, error } = await supabase.from(frameTable).select("revision,snapshot,updated_at").eq("id", true).single();
    if (error) throw error;
    return json(data);
  }
  if (action === "frame-file" && req.method === "GET") {
    const path = url.searchParams.get("path");
    if (!validFramePath(path)) return json({ error: "Invalid frame file." }, 400);
    const { data, error } = await supabase.storage.from(bucket).download(path);
    if (error || !data) return json({ error: "Unable to load a saved page image." }, 404);
    return new Response(data, { headers: { ...cors, "Content-Type": "application/octet-stream" } });
  }
  if (action === "frame-upload" && req.method === "POST") {
    const path = url.searchParams.get("path");
    if (!validFramePath(path)) return json({ error: "Invalid frame image path." }, 400);
    if (Number(req.headers.get("content-length") || 0) > maxChunk) return json({ error: "Image chunk too large." }, 413);
    const bytes = await req.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > maxChunk) return json({ error: "Invalid image chunk." }, 413);
    const { error } = await supabase.storage.from(bucket).upload(path, bytes, { contentType: "application/octet-stream", upsert: true, cacheControl: "0" });
    if (error) throw error;
    return json({ ok: true });
  }
  if (action === "frame-save" && req.method === "PUT") {
    const limit = 10 * 1024 * 1024;
    if (Number(req.headers.get("content-length") || 0) > limit) return json({ error: "Project layout is too large." }, 413);
    const body = await req.text();
    if (utf8.encode(body).length > limit) return json({ error: "Project layout is too large." }, 413);
    let payload;
    try { payload = JSON.parse(body); } catch { return json({ error: "Invalid project layout." }, 400); }
    const { revision, snapshot } = payload ?? {};
    if (!Number.isSafeInteger(revision) || revision < 0 || !snapshot || snapshot.v !== 1 ||
        !Array.isArray(snapshot.pages) || !snapshot.pages.length || snapshot.pages.length > 1000 ||
        snapshot.pages.some((page: unknown) => !page || typeof page !== "object" || !Array.isArray((page as Record<string, unknown>).elements))) {
      return json({ error: "Invalid frame project." }, 400);
    }
    let paths: string[];
    try { paths = [...frameReferenced(snapshot)]; }
    catch { return json({ error: "Upload all frame images before saving." }, 400); }
    // This RPC verifies all referenced image chunks and atomically increments
    // the revision only if another editor has not saved a newer project.
    const { data, error } = await supabase.rpc("comic_frame_save", { p_revision: revision, p_snapshot: snapshot, p_paths: paths });
    if (error?.code === "23514") return json({ error: "One or more images did not upload. Please retry." }, 422);
    if (error) throw error;
    if (!data?.length) return json({ error: "Another editor saved a newer project." }, 409);
    return json({ revision: data[0].revision });
  }
  return json({ error: "Unknown frame action." }, 404);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const url = new URL(req.url), action = url.searchParams.get("action") || "state";
  try {
    if (action === "unlock" && req.method === "POST") return await unlock(req);
    const role = await authorize(req);
    if (!role) return json({ error: "Password required." }, 401);
    if (action === "session" && req.method === "GET") return json({ role });
    if (action === "lock" && req.method === "POST") {
      const { error } = await supabase.from(sessions).delete().eq("token_hash", await sha(req.headers.get("x-comic-access") || ""));
      if (error) throw error;
      return json({ ok: true });
    }
    if (action === "state" && req.method === "GET") {
      const state = await getState();
      return json(role === "editor" ? state : { revision: state.revision, snapshot: viewerSnapshot(state.snapshot) });
    }
    if (action === "file" && req.method === "GET") {
      const path = url.searchParams.get("path");
      if (!validPath(path)) return json({ error: "Invalid file." }, 400);
      // Viewers can download only files referenced by the current published snapshot.
      if (role === "viewer" && !referenced(viewerSnapshot((await getState()).snapshot)).has(path)) return json({ error: "Not found." }, 404);
      const { data, error } = await supabase.storage.from(bucket).download(path);
      if (error || !data) {
        const status = Number((error as { statusCode?: string; status?: number } | null)?.statusCode || (error as { status?: number } | null)?.status || 0);
        if (!error || status === 404 || /not found|not_found|missing/i.test(error.message)) return json({}, 404);
        throw error;
      }
      return new Response(data, { headers: { ...cors, "Content-Type": "application/octet-stream" } });
    }
    // Server-side role enforcement: a viewer cannot write or delete even by calling the API manually.
    if (role !== "editor") return json({ error: "Editor password required." }, 403);
    if (action.startsWith("frame-")) return await frameOperation(req, url, action);
    if (action === "upload" && req.method === "POST") {
      const path = url.searchParams.get("path");
      if (!validPath(path)) return json({ error: "Invalid file path." }, 400);
      if (Number(req.headers.get("content-length") || 0) > maxChunk) return json({ error: "File chunk too large." }, 413);
      const bytes = await req.arrayBuffer();
      if (bytes.byteLength > maxChunk) return json({ error: "File chunk too large." }, 413);
      const { error } = await supabase.storage.from(bucket).upload(path, bytes, { contentType: "application/octet-stream", upsert: true, cacheControl: "0" });
      if (error) throw error;
      return json({ ok: true });
    }
    if (action === "save" && req.method === "PUT") {
      if (Number(req.headers.get("content-length") || 0) > 10 * 1024 * 1024) return json({ error: "Vault metadata is too large." }, 413);
      const { revision, snapshot } = await req.json();
      if (!Number.isSafeInteger(revision) || revision < 0 || !snapshot || !Array.isArray(snapshot.characters) || !Array.isArray(snapshot.comics)) {
        return json({ error: "Invalid vault state." }, 400);
      }
      // Old clients merged all comics into one on load. Once the new chapter
      // format has been saved, never accept a snapshot from those clients.
      if (snapshot.chapterSchema !== 1 && (await getState()).snapshot.chapterSchema === 1) {
        return json({ error: "Refresh the vault before editing." }, 409);
      }
      referenced(snapshot);
      const { data, error } = await supabase.from(table).update({ snapshot, revision: revision + 1, updated_at: new Date().toISOString() }).eq("id", true).eq("revision", revision).select("revision");
      if (error) throw error;
      if (!data?.length) return json({ error: "Another editor saved a newer version." }, 409);
      return json({ revision: data[0].revision });
    }
    if (action === "cleanup" && req.method === "DELETE") {
      const { paths } = await req.json();
      if (!Array.isArray(paths) || paths.length > 50 || !paths.every(validPath)) return json({ error: "Invalid file list." }, 400);
      const current = referenced((await getState()).snapshot);
      const unused = paths.filter((p: string) => !current.has(p));
      if (unused.length) { const { error } = await supabase.storage.from(bucket).remove(unused); if (error) throw error; }
      return json({ ok: true });
    }
    return json({ error: "Unknown action." }, 404);
  } catch (e) {
    // Do not log password bodies, credentials or access tokens.
    console.error("comic-vault operation failed:", action, e instanceof Error ? e.message : "database or storage request failed");
    return json({ error: "Unable to complete the vault operation." }, 500);
  }
});
