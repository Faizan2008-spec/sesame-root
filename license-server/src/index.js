/**
 * Cloudflare Worker + KV License API for sesame-root (Amazon Music).
 *
 * Public endpoints:
 *   GET  /health            -> { ok: true, time }
 *   POST /verify            -> { key, hwid } -> validates, auto-binds HWID on first use
 *
 * Admin endpoints (require header: Authorization: Bearer <ADMIN_TOKEN>):
 *   POST   /admin/create     -> { count?, days?, prefix?, note?, key? }
 *   POST   /admin/ban        -> { key, banned?, reason? }
 *   POST   /admin/reset-hwid -> { key }
 *   POST   /admin/extend     -> { key, days }
 *   DELETE /admin/delete     -> { key }
 *   GET    /admin/info?key=  -> full key record
 *   GET    /admin/list       -> list keys (?limit=&cursor=)
 *
 * Required bindings:
 *   env.LICENSES    - Cloudflare KV namespace
 *   env.ADMIN_TOKEN - Cloudflare Worker secret (set via `wrangler secret put ADMIN_TOKEN`)
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const LAST_SEEN_WRITE_INTERVAL_MS = 6 * 60 * 60 * 1000; // reduce KV write usage
const KEY_PREFIX = "key:";
const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // avoids 0/O/1/I ambiguity

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
    },
  });
}

function normalizeKey(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().toUpperCase().replace(/\s+/g, "");
}

function normalizeHwid(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().toUpperCase();
}

function isValidKeyFormat(key) {
  return key.length >= 6 && key.length <= 64 && /^[A-Z0-9_-]+$/.test(key);
}

function isValidHwidFormat(hwid) {
  return hwid.length >= 8 && hwid.length <= 128 && /^[A-Z0-9:_-]+$/.test(hwid);
}

function randomChunk(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += KEY_ALPHABET[bytes[i] % KEY_ALPHABET.length];
  }
  return out;
}

function generateKey(prefix = "AMZ") {
  const cleanPrefix = (typeof prefix === "string" ? prefix : "AMZ")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8) || "AMZ";
  return `${cleanPrefix}-${randomChunk(4)}-${randomChunk(4)}-${randomChunk(4)}`;
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function isAuthorizedAdmin(request, env) {
  const expected = env.ADMIN_TOKEN;
  if (typeof expected !== "string" || expected.length < 16) {
    return { ok: false, status: 500, message: "ADMIN_TOKEN secret is not configured" };
  }
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) {
    return { ok: false, status: 401, message: "Missing bearer token" };
  }
  const token = auth.slice(7).trim();
  if (!timingSafeEqual(token, expected)) {
    return { ok: false, status: 403, message: "Invalid admin token" };
  }
  return { ok: true };
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function loadRecord(env, key) {
  const raw = await env.LICENSES.get(KEY_PREFIX + key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveRecord(env, key, record) {
  await env.LICENSES.put(KEY_PREFIX + key, JSON.stringify(record));
}

function recordStatus(record, now) {
  if (record.banned) return "banned";
  if (typeof record.expiresAt === "number" && now >= record.expiresAt) return "expired";
  return record.hwid ? "active_bound" : "active_unbound";
}

async function handleVerify(request, env) {
  const body = await readJsonBody(request);
  if (!body) {
    return json({ valid: false, code: "bad_request", message: "Invalid JSON body" }, 400);
  }

  const key = normalizeKey(body.key);
  const hwid = normalizeHwid(body.hwid);

  if (!isValidKeyFormat(key)) {
    return json({ valid: false, code: "invalid_key", message: "Invalid license key format" }, 400);
  }
  if (!isValidHwidFormat(hwid)) {
    return json({ valid: false, code: "invalid_hwid", message: "Invalid device ID" }, 400);
  }

  const record = await loadRecord(env, key);
  if (!record) {
    return json({ valid: false, code: "invalid_key", message: "Invalid license key" }, 404);
  }

  const now = Date.now();

  if (record.banned) {
    const reason = record.banReason ? `: ${record.banReason}` : "";
    return json(
      { valid: false, code: "banned", message: `This key has been banned${reason}` },
      403,
    );
  }

  if (typeof record.expiresAt === "number" && now >= record.expiresAt) {
    return json(
      {
        valid: false,
        code: "expired",
        message: "This key has expired",
        expiresAt: record.expiresAt,
      },
      403,
    );
  }

  let shouldSave = false;
  if (!record.hwid) {
    // First activation: lock this key to the caller's device ID
    record.hwid = hwid;
    record.boundAt = now;
    record.lastSeenAt = now;
    shouldSave = true;
  } else if (record.hwid !== hwid) {
    return json(
      {
        valid: false,
        code: "hwid_mismatch",
        message: "This key is already bound to another device",
      },
      403,
    );
  } else if (!record.lastSeenAt || now - record.lastSeenAt >= LAST_SEEN_WRITE_INTERVAL_MS) {
    record.lastSeenAt = now;
    shouldSave = true;
  }

  if (shouldSave) {
    await saveRecord(env, key, record);
  }

  return json({
    valid: true,
    code: "ok",
    expiresAt: typeof record.expiresAt === "number" ? record.expiresAt : null,
    note: record.note || null,
    hwidBound: true,
    serverTime: now,
  });
}

async function handleAdminCreate(request, env) {
  const body = (await readJsonBody(request)) || {};
  const countRaw = body.key ? 1 : Number(body.count ?? 1);
  if (!Number.isInteger(countRaw) || countRaw < 1 || countRaw > 100) {
    return json({ ok: false, message: "count must be an integer between 1 and 100" }, 400);
  }

  let days = null;
  if (body.days !== undefined && body.days !== null && body.days !== "") {
    const parsed = Number(body.days);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return json({ ok: false, message: "days must be a non-negative number (0 = lifetime)" }, 400);
    }
    days = parsed === 0 ? null : parsed;
  }

  const now = Date.now();
  const expiresAt = days === null ? null : Math.round(now + days * DAY_MS);
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) : "";
  const created = [];

  for (let i = 0; i < countRaw; i++) {
    let key = "";
    if (body.key) {
      key = normalizeKey(body.key);
      if (!isValidKeyFormat(key)) {
        return json({ ok: false, message: "Custom key format is invalid" }, 400);
      }
      if (await loadRecord(env, key)) {
        return json({ ok: false, message: "Key already exists" }, 409);
      }
    } else {
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = generateKey(body.prefix);
        if (!(await loadRecord(env, candidate))) {
          key = candidate;
          break;
        }
      }
      if (!key) {
        return json({ ok: false, message: "Failed to allocate unique key" }, 500);
      }
    }

    const record = {
      key,
      createdAt: now,
      expiresAt,
      hwid: null,
      boundAt: null,
      lastSeenAt: null,
      banned: false,
      banReason: null,
      note: note || null,
    };
    await saveRecord(env, key, record);
    created.push(record);
  }

  return json({ ok: true, count: created.length, keys: created }, 201);
}

async function handleAdminBan(request, env) {
  const body = await readJsonBody(request);
  const key = normalizeKey(body?.key);
  if (!isValidKeyFormat(key)) {
    return json({ ok: false, message: "Invalid key" }, 400);
  }
  const record = await loadRecord(env, key);
  if (!record) {
    return json({ ok: false, message: "Key not found" }, 404);
  }
  const banned = body?.banned !== undefined ? Boolean(body.banned) : true;
  record.banned = banned;
  record.banReason = banned && typeof body?.reason === "string"
    ? body.reason.trim().slice(0, 120) || null
    : null;
  await saveRecord(env, key, record);
  return json({ ok: true, record });
}

async function handleAdminResetHwid(request, env) {
  const body = await readJsonBody(request);
  const key = normalizeKey(body?.key);
  if (!isValidKeyFormat(key)) {
    return json({ ok: false, message: "Invalid key" }, 400);
  }
  const record = await loadRecord(env, key);
  if (!record) {
    return json({ ok: false, message: "Key not found" }, 404);
  }
  record.hwid = null;
  record.boundAt = null;
  await saveRecord(env, key, record);
  return json({ ok: true, record });
}

async function handleAdminExtend(request, env) {
  const body = await readJsonBody(request);
  const key = normalizeKey(body?.key);
  const days = Number(body?.days);
  if (!isValidKeyFormat(key)) {
    return json({ ok: false, message: "Invalid key" }, 400);
  }
  if (!Number.isFinite(days) || days <= 0) {
    return json({ ok: false, message: "days must be > 0" }, 400);
  }
  const record = await loadRecord(env, key);
  if (!record) {
    return json({ ok: false, message: "Key not found" }, 404);
  }
  const now = Date.now();
  const base = typeof record.expiresAt === "number" && record.expiresAt > now
    ? record.expiresAt
    : now;
  record.expiresAt = Math.round(base + days * DAY_MS);
  await saveRecord(env, key, record);
  return json({ ok: true, record });
}

async function handleAdminDelete(request, env) {
  const body = await readJsonBody(request);
  const key = normalizeKey(body?.key);
  if (!isValidKeyFormat(key)) {
    return json({ ok: false, message: "Invalid key" }, 400);
  }
  await env.LICENSES.delete(KEY_PREFIX + key);
  return json({ ok: true, deleted: key });
}

async function handleAdminInfo(url, env) {
  const key = normalizeKey(url.searchParams.get("key"));
  if (!isValidKeyFormat(key)) {
    return json({ ok: false, message: "Invalid key" }, 400);
  }
  const record = await loadRecord(env, key);
  if (!record) {
    return json({ ok: false, message: "Key not found" }, 404);
  }
  return json({ ok: true, status: recordStatus(record, Date.now()), record });
}

async function handleAdminList(url, env) {
  const limitRaw = Number(url.searchParams.get("limit") || 50);
  const limit = Math.min(Math.max(Number.isInteger(limitRaw) ? limitRaw : 50, 1), 100);
  const cursor = url.searchParams.get("cursor") || undefined;
  const page = await env.LICENSES.list({ prefix: KEY_PREFIX, limit, cursor });
  const now = Date.now();
  const items = [];
  for (const entry of page.keys) {
    const raw = await env.LICENSES.get(entry.name);
    if (!raw) continue;
    try {
      const record = JSON.parse(raw);
      items.push({ ...record, status: recordStatus(record, now) });
    } catch {
      // Skip corrupted entries
    }
  }
  return json({
    ok: true,
    items,
    listComplete: page.list_complete,
    cursor: page.cursor || null,
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "GET" && path === "/health") {
      return json({ ok: true, time: Date.now() });
    }

    if (request.method === "POST" && path === "/verify") {
      return handleVerify(request, env);
    }

    if (path.startsWith("/admin/")) {
      const auth = isAuthorizedAdmin(request, env);
      if (!auth.ok) {
        return json({ ok: false, message: auth.message }, auth.status);
      }
      if (request.method === "POST" && path === "/admin/create") {
        return handleAdminCreate(request, env);
      }
      if (request.method === "POST" && path === "/admin/ban") {
        return handleAdminBan(request, env);
      }
      if (request.method === "POST" && path === "/admin/reset-hwid") {
        return handleAdminResetHwid(request, env);
      }
      if (request.method === "POST" && path === "/admin/extend") {
        return handleAdminExtend(request, env);
      }
      if (request.method === "DELETE" && path === "/admin/delete") {
        return handleAdminDelete(request, env);
      }
      if (request.method === "GET" && path === "/admin/info") {
        return handleAdminInfo(url, env);
      }
      if (request.method === "GET" && path === "/admin/list") {
        return handleAdminList(url, env);
      }
    }

    return json({ ok: false, message: "Not found" }, 404);
  },
};
