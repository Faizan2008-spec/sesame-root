import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

function createMockEnv(adminToken = "super-secret-admin-token-123456") {
  const store = new Map();
  return {
    ADMIN_TOKEN: adminToken,
    LICENSES: {
      async get(key) {
        return store.has(key) ? store.get(key) : null;
      },
      async put(key, val) {
        store.set(key, val);
      },
      async delete(key) {
        store.delete(key);
      },
      async list({ prefix = "" } = {}) {
        const keys = [];
        for (const name of store.keys()) {
          if (name.startsWith(prefix)) keys.push({ name });
        }
        return { keys, list_complete: true, cursor: null };
      },
    },
  };
}

async function req(env, method, path, { body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const response = await worker.fetch(
    new Request(`https://example.workers.dev${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
    env,
  );
  return { status: response.status, data: await response.json() };
}

test("full license lifecycle: create, bind HWID, reject other device, reset, ban, extend, expire, delete", async () => {
  const env = createMockEnv();
  const token = env.ADMIN_TOKEN;

  // Health
  const health = await req(env, "GET", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);

  // Admin endpoints reject missing/bad token
  assert.equal((await req(env, "GET", "/admin/list")).status, 401);
  assert.equal((await req(env, "GET", "/admin/list", { token: "wrong-token-12345678" })).status, 403);

  // Create a 7-day key
  const created = await req(env, "POST", "/admin/create", {
    token,
    body: { count: 1, days: 7, prefix: "AMZ", note: "tester" },
  });
  assert.equal(created.status, 201);
  const key = created.data.keys[0].key;
  assert.match(key, /^AMZ-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  // Verify on Device A -> binds HWID
  const v1 = await req(env, "POST", "/verify", {
    body: { key: key.toLowerCase(), hwid: "aaaa-bbbb-cccc-1111" },
  });
  assert.equal(v1.status, 200);
  assert.equal(v1.data.valid, true);
  assert.equal(v1.data.hwidBound, true);
  assert.equal(typeof v1.data.expiresAt, "number");

  // Re-verify on Device A -> still valid
  const v2 = await req(env, "POST", "/verify", {
    body: { key, hwid: "AAAA-BBBB-CCCC-1111" },
  });
  assert.equal(v2.status, 200);
  assert.equal(v2.data.valid, true);

  // Verify on Device B -> rejected (hwid_mismatch)
  const v3 = await req(env, "POST", "/verify", {
    body: { key, hwid: "DDDD-EEEE-FFFF-2222" },
  });
  assert.equal(v3.status, 403);
  assert.equal(v3.data.valid, false);
  assert.equal(v3.data.code, "hwid_mismatch");

  // Reset HWID -> Device B can now bind
  const rst = await req(env, "POST", "/admin/reset-hwid", { token, body: { key } });
  assert.equal(rst.status, 200);
  const v4 = await req(env, "POST", "/verify", {
    body: { key, hwid: "DDDD-EEEE-FFFF-2222" },
  });
  assert.equal(v4.status, 200);
  assert.equal(v4.data.valid, true);

  // Ban key -> rejected
  const ban = await req(env, "POST", "/admin/ban", {
    token,
    body: { key, banned: true, reason: "chargeback" },
  });
  assert.equal(ban.status, 200);
  const v5 = await req(env, "POST", "/verify", {
    body: { key, hwid: "DDDD-EEEE-FFFF-2222" },
  });
  assert.equal(v5.status, 403);
  assert.equal(v5.data.code, "banned");
  assert.match(v5.data.message, /chargeback/);

  // Unban -> valid again
  await req(env, "POST", "/admin/ban", { token, body: { key, banned: false } });
  const v6 = await req(env, "POST", "/verify", {
    body: { key, hwid: "DDDD-EEEE-FFFF-2222" },
  });
  assert.equal(v6.status, 200);

  // Force expiry -> rejected
  const raw = JSON.parse(await env.LICENSES.get("key:" + key));
  raw.expiresAt = Date.now() - 1000;
  await env.LICENSES.put("key:" + key, JSON.stringify(raw));
  const v7 = await req(env, "POST", "/verify", {
    body: { key, hwid: "DDDD-EEEE-FFFF-2222" },
  });
  assert.equal(v7.status, 403);
  assert.equal(v7.data.code, "expired");

  // Extend -> valid again
  const ext = await req(env, "POST", "/admin/extend", { token, body: { key, days: 10 } });
  assert.equal(ext.status, 200);
  const v8 = await req(env, "POST", "/verify", {
    body: { key, hwid: "DDDD-EEEE-FFFF-2222" },
  });
  assert.equal(v8.status, 200);

  // List & Delete
  const list = await req(env, "GET", "/admin/list", { token });
  assert.equal(list.data.items.length, 1);
  assert.equal(list.data.items[0].status, "active_bound");

  await req(env, "DELETE", "/admin/delete", { token, body: { key } });
  const v9 = await req(env, "POST", "/verify", {
    body: { key, hwid: "DDDD-EEEE-FFFF-2222" },
  });
  assert.equal(v9.status, 404);
  assert.equal(v9.data.code, "invalid_key");
});
