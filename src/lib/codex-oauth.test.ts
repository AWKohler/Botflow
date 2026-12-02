/**
 * Codex (ChatGPT-plan) token handling on the OpenCode path.
 *
 * Regression for "UnknownError: Token refresh failed: 401" that survived a
 * sign-out/sign-in: the sandbox got a fresh access token paired with the
 * pre-rotation (dead) refresh token and a stale expiry, and every following
 * turn re-adopted that dead pair from the sandbox over the stored one.
 */
import { http, HttpResponse } from "msw";
import { describe, expect, test, vi } from "vitest";
import { getUserCredentials, setUserCredentials } from "@/lib/user-credentials";

// Lets a test make the save after a refresh fail.
const saves = vi.hoisted(() => ({ failing: false }));
vi.mock("@/lib/user-credentials", async (orig) => {
  const real = await orig<typeof import("@/lib/user-credentials")>();
  return {
    ...real,
    setUserCredentials: async (...args: Parameters<typeof real.setUserCredentials>) => {
      if (saves.failing) throw new Error("metadata store unavailable");
      return real.setUserCredentials(...args);
    },
  };
});
import { createUser } from "@/test/auth";
import { setupTestDb } from "@/test/db";
import { server } from "@/test/network";
import {
  codexNeedsRefresh,
  getFreshCodexCredentials,
} from "./codex-oauth";

setupTestDb();

const NOW = Date.now();
const HOUR = 60 * 60 * 1000;
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const EXPIRED = {
  codexOAuthAccessToken: "a1",
  codexOAuthRefreshToken: "r1",
  codexOAuthExpiresAt: NOW - HOUR,
};


describe("codexNeedsRefresh", () => {
  test("refreshes within 5 minutes of expiry, not before; unknown expiry never forces it", () => {
    expect(codexNeedsRefresh(NOW + 2 * 60 * 1000, NOW)).toBe(true);
    expect(codexNeedsRefresh(NOW - HOUR, NOW)).toBe(true);
    expect(codexNeedsRefresh(NOW + HOUR, NOW)).toBe(false);
    expect(codexNeedsRefresh(null, NOW)).toBe(false);
  });
});

describe("getFreshCodexCredentials", () => {
  function mockRefresh(status: number, body: object) {
    const called = vi.fn();
    server.use(
      http.post(TOKEN_URL, async ({ request }) => {
        called(Object.fromEntries(new URLSearchParams(await request.text())));
        return HttpResponse.json(body, { status });
      }),
    );
    return called;
  }

  test("a still-valid sign-in is returned as one complete set (no network)", async () => {
    const out = await getFreshCodexCredentials(
      { codexOAuthAccessToken: "a1", codexOAuthRefreshToken: "r1", codexOAuthExpiresAt: NOW + HOUR },
      "user",
    );
    expect(out).toEqual({ accessToken: "a1", refreshToken: "r1", expiresAt: NOW + HOUR });
  });

  test("a refresh returns the WHOLE rotated set, never the old refresh token or expiry", async () => {
    await createUser({ id: "u1" });
    await setUserCredentials("u1", EXPIRED);
    const called = mockRefresh(200, { access_token: "a2", refresh_token: "r2", expires_in: 864000 });

    const out = await getFreshCodexCredentials(EXPIRED, "u1");

    expect(called).toHaveBeenCalledWith({
      grant_type: "refresh_token",
      refresh_token: "r1",
      client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
    });
    expect(out?.accessToken).toBe("a2");
    expect(out?.refreshToken).toBe("r2");
    // OpenCode refreshes for itself once `expires` passes, so a past value
    // here is what sent it back to OpenAI with a dead token.
    expect(out?.expiresAt).toBeGreaterThan(Date.now());

    const stored = await getUserCredentials("u1");
    expect(stored.codexOAuthRefreshToken).toBe("r2");
    expect(stored.codexOAuthExpiresAt).toBe(out?.expiresAt);
  });

  test("the rotated set survives a failed save, and the next request uses it instead of refreshing again", async () => {
    await createUser({ id: "u-save" });
    await setUserCredentials("u-save", EXPIRED);
    const called = mockRefresh(200, { access_token: "a2", refresh_token: "r2", expires_in: 864000 });
    saves.failing = true;
    try {
      const out = await getFreshCodexCredentials(EXPIRED, "u-save");
      expect(out?.refreshToken).toBe("r2");
      // Still the old pair in the store, but the rescued copy wins.
      const again = await getFreshCodexCredentials(await getUserCredentials("u-save"), "u-save");
      expect(again).toMatchObject({ accessToken: "a2", refreshToken: "r2" });
      expect(called).toHaveBeenCalledTimes(1);
    } finally {
      saves.failing = false;
    }
  });

  test("a caller holding stale credentials never sends the already-used refresh token", async () => {
    await createUser({ id: "u-stale" });
    await setUserCredentials("u-stale", EXPIRED);
    const called = mockRefresh(200, { access_token: "a2", refresh_token: "r2", expires_in: 864000 });
    const stale = await getUserCredentials("u-stale"); // read before A refreshes
    await getFreshCodexCredentials(stale, "u-stale"); // A refreshes r1 → r2
    const out = await getFreshCodexCredentials(stale, "u-stale"); // B, later, with r1 in hand
    expect(called).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ accessToken: "a2", refreshToken: "r2" });
  });

  test("a rejected refresh returns null, never the expired token", async () => {
    await createUser({ id: "u2" });
    await setUserCredentials("u2", EXPIRED);
    mockRefresh(401, { error: { code: "refresh_token_expired" } });
    expect(await getFreshCodexCredentials(EXPIRED, "u2")).toBeNull();
  });

  test("losing a refresh race uses the winner's set instead of asking to reconnect", async () => {
    await createUser({ id: "u3" });
    const winnerExpiry = NOW + 10 * 24 * HOUR;
    await setUserCredentials("u3", {
      codexOAuthAccessToken: "winner-access",
      codexOAuthRefreshToken: "winner-refresh",
      codexOAuthExpiresAt: winnerExpiry,
    });
    mockRefresh(401, { error: { code: "refresh_token_reused" } });

    expect(await getFreshCodexCredentials(EXPIRED, "u3")).toEqual({
      accessToken: "winner-access",
      refreshToken: "winner-refresh",
      expiresAt: winnerExpiry,
    });
  });

  test.each([429, 500, 503])("an OpenAI %i keeps the existing set rather than forcing a reconnect", async (status) => {
    await createUser({ id: `u-${status}` });
    await setUserCredentials(`u-${status}`, EXPIRED);
    mockRefresh(status, { error: "unavailable" });
    expect(await getFreshCodexCredentials(EXPIRED, `u-${status}`)).toEqual({
      accessToken: "a1",
      refreshToken: "r1",
      expiresAt: EXPIRED.codexOAuthExpiresAt,
    });
  });

  test("a network failure keeps the existing set", async () => {
    await createUser({ id: "u-net" });
    await setUserCredentials("u-net", EXPIRED);
    server.use(http.post(TOKEN_URL, () => HttpResponse.error()));
    expect((await getFreshCodexCredentials(EXPIRED, "u-net"))?.refreshToken).toBe("r1");
  });

  test("near expiry with no refresh token asks for a reconnect", async () => {
    await createUser({ id: "u-norefresh" });
    await setUserCredentials("u-norefresh", { ...EXPIRED, codexOAuthRefreshToken: null });
    expect(
      await getFreshCodexCredentials({ ...EXPIRED, codexOAuthRefreshToken: null }, "u-norefresh"),
    ).toBeNull();
  });

  test("no sign-in → null", async () => {
    expect(
      await getFreshCodexCredentials(
        { codexOAuthAccessToken: null, codexOAuthRefreshToken: null, codexOAuthExpiresAt: null },
        "user",
      ),
    ).toBeNull();
  });
});

describe("refresh lock", () => {
  test("parallel requests with an expiring token refresh it once", async () => {
    const USER_ID = "user_lock";
    await createUser({ id: USER_ID });
    await setUserCredentials(USER_ID, EXPIRED);
    let refreshes = 0;
    server.use(
      http.post(TOKEN_URL, async () => {
        refreshes += 1;
        await new Promise((r) => setTimeout(r, 50));
        return HttpResponse.json({ access_token: "a2", refresh_token: "r2", expires_in: 3600 });
      }),
    );
    const results = await Promise.all(
      Array.from({ length: 4 }, async () => getFreshCodexCredentials(await getUserCredentials(USER_ID), USER_ID)),
    );
    expect(refreshes).toBe(1);
    expect(results.every((r) => r?.accessToken === "a2" && r.refreshToken === "r2")).toBe(true);
  });
});

describe("chatgptAccountId", () => {
  test("reads the account id claim from an access token", async () => {
    const { chatgptAccountId } = await import("./codex-oauth");
    const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_9" } })).toString("base64url");
    expect(chatgptAccountId(`x.${payload}.y`)).toBe("acct_9");
    expect(chatgptAccountId("not-a-jwt")).toBeNull();
  });
});

describe("an unsaved rotation", () => {
  test("is saved once the store works again, and the copy is dropped", async () => {
    await createUser({ id: "u-recover" });
    await setUserCredentials("u-recover", EXPIRED);
    const called = mockRefreshOnce();
    saves.failing = true;
    await getFreshCodexCredentials(EXPIRED, "u-recover");
    saves.failing = false;
    // Later, the stored token is (again) near expiry; under the lock the
    // rescued pair is newer, so it is saved instead of refreshing r1 again.
    const out = await getFreshCodexCredentials(await getUserCredentials("u-recover"), "u-recover");
    expect(out).toMatchObject({ accessToken: "a2", refreshToken: "r2" });
    expect(called).toHaveBeenCalledTimes(1);
    expect((await getUserCredentials("u-recover")).codexOAuthRefreshToken).toBe("r2");
  });

  function mockRefreshOnce() {
    const called = vi.fn();
    server.use(
      http.post(TOKEN_URL, async () => {
        called();
        return HttpResponse.json({ access_token: "a2", refresh_token: "r2", expires_in: 864000 });
      }),
    );
    return called;
  }
});

describe("disconnect", () => {
  test("an unsaved rotation can't bring a disconnected sign-in back", async () => {
    const { clearUserCredentials } = await import("@/lib/user-credentials");
    const { clearRescuedCodexCredentials, withCodexSignInLock } = await import("./codex-oauth");
    await createUser({ id: "u-disc" });
    await setUserCredentials("u-disc", EXPIRED);
    server.use(http.post(TOKEN_URL, () => HttpResponse.json({ access_token: "a2", refresh_token: "r2", expires_in: 864000 })));
    saves.failing = true;
    await getFreshCodexCredentials(EXPIRED, "u-disc"); // leaves an unsaved rotation
    saves.failing = false;
    await withCodexSignInLock("u-disc", async (changing) => {
      await changing();
      await clearUserCredentials("u-disc", ["codexOAuthAccessToken", "codexOAuthRefreshToken", "codexOAuthExpiresAt", "codexOAuthAccountId"]);
      await clearRescuedCodexCredentials("u-disc");
    });
    // A caller still holding the old (pre-disconnect) credentials gets nothing.
    expect(await getFreshCodexCredentials(EXPIRED, "u-disc")).toBeNull();
    expect((await getUserCredentials("u-disc")).codexOAuthAccessToken).toBeNull();
  });
});

describe("sign-in changes and refreshes take turns", () => {
  test("a disconnect waits for a refresh in progress, then wins", async () => {
    const { clearUserCredentials } = await import("@/lib/user-credentials");
    const { clearRescuedCodexCredentials, withCodexSignInLock } = await import("./codex-oauth");
    await createUser({ id: "u-slow" });
    await setUserCredentials("u-slow", EXPIRED);
    server.use(
      http.post(TOKEN_URL, async () => {
        await new Promise((r) => setTimeout(r, 500));
        return HttpResponse.json({ access_token: "a2", refresh_token: "r2", expires_in: 864000 });
      }),
    );
    const refreshing = getFreshCodexCredentials(EXPIRED, "u-slow");
    await new Promise((r) => setTimeout(r, 100));
    await withCodexSignInLock("u-slow", async (changing) => {
      await changing();
      await clearUserCredentials("u-slow", ["codexOAuthAccessToken", "codexOAuthRefreshToken", "codexOAuthExpiresAt", "codexOAuthAccountId"]);
      await clearRescuedCodexCredentials("u-slow");
    });
    expect((await refreshing)?.accessToken).toBe("a2");
    expect((await getUserCredentials("u-slow")).codexOAuthAccessToken).toBeNull();
    expect(await getFreshCodexCredentials(EXPIRED, "u-slow")).toBeNull();
  });

  test("a sign-in change that lost its lock writes nothing", async () => {
    const { redis } = await import("@/lib/redis");
    const { CodexSignInBusyError, withCodexSignInLock } = await import("./codex-oauth");
    await createUser({ id: "u-late" });
    await setUserCredentials("u-late", EXPIRED);
    const attempt = withCodexSignInLock("u-late", async (changing) => {
      // The redemption outlived the lock and a disconnect took it.
      await redis.set("codex-refresh-lock:u-late", "someone-else");
      await changing();
      await setUserCredentials("u-late", { codexOAuthAccessToken: "new" });
    });
    await expect(attempt).rejects.toBeInstanceOf(CodexSignInBusyError);
    expect((await getUserCredentials("u-late")).codexOAuthAccessToken).toBe("a1");
    await redis.del("codex-refresh-lock:u-late");
  });

  test("a refresh whose lock expired (renewal finds no key) saves nothing", async () => {
    const { redis } = await import("@/lib/redis");
    await createUser({ id: "u-exp" });
    await setUserCredentials("u-exp", EXPIRED);
    server.use(
      http.post(TOKEN_URL, async () => {
        await redis.del("codex-refresh-lock:u-exp");
        return HttpResponse.json({ access_token: "a2", refresh_token: "r2", expires_in: 864000 });
      }),
    );
    expect((await getFreshCodexCredentials(EXPIRED, "u-exp"))?.accessToken).toBe("a2");
    expect((await getUserCredentials("u-exp")).codexOAuthAccessToken).toBe("a1");
  });

  test("a Redis error while checking the lock, within its lease, doesn't drop the refreshed pair", async () => {
    const { redis } = await import("@/lib/redis");
    await createUser({ id: "u-blip" });
    await setUserCredentials("u-blip", EXPIRED);
    server.use(http.post(TOKEN_URL, () => HttpResponse.json({ access_token: "a2", refresh_token: "r2", expires_in: 864000 })));
    const expire = vi.spyOn(redis, "expire").mockRejectedValue(new Error("redis down"));
    try {
      expect((await getFreshCodexCredentials(EXPIRED, "u-blip"))?.accessToken).toBe("a2");
    } finally {
      expire.mockRestore();
    }
    expect((await getUserCredentials("u-blip")).codexOAuthAccessToken).toBe("a2");
  });

  test("a Redis call that hangs past the lease and then fails counts as lost", async () => {
    const { redis } = await import("@/lib/redis");
    const { CodexSignInLockLostError, withCodexSignInLock } = await import("./codex-oauth");
    await createUser({ id: "u-hang" });
    await setUserCredentials("u-hang", EXPIRED);
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const attempt = withCodexSignInLock("u-hang", async (changing) => {
      const expire = vi.spyOn(redis, "expire").mockImplementation(async () => {
        offset += 60_000; // the call hung for a minute
        throw new Error("redis timeout");
      });
      try {
        await changing();
      } finally {
        expire.mockRestore();
      }
      await setUserCredentials("u-hang", { codexOAuthAccessToken: "new" });
    });
    try {
      await expect(attempt).rejects.toBeInstanceOf(CodexSignInLockLostError);
    } finally {
      now.mockRestore();
    }
    expect((await getUserCredentials("u-hang")).codexOAuthAccessToken).toBe("a1");
    await redis.del("codex-refresh-lock:u-hang");
  });

  test("a lock check whose reply arrives after the lease counts as lost", async () => {
    const { redis } = await import("@/lib/redis");
    const { CodexSignInLockLostError, withCodexSignInLock } = await import("./codex-oauth");
    await createUser({ id: "u-late-ok" });
    await setUserCredentials("u-late-ok", EXPIRED);
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const realGet = redis.get.bind(redis);
    const attempt = withCodexSignInLock("u-late-ok", async (changing) => {
      const get = vi.spyOn(redis, "get").mockImplementation(async (k: string) => {
        const v = await realGet(k);
        offset += 60_000; // our token, but the reply took a minute
        return v;
      });
      try {
        await changing();
      } finally {
        get.mockRestore();
      }
      await setUserCredentials("u-late-ok", { codexOAuthAccessToken: "new" });
    });
    try {
      await expect(attempt).rejects.toBeInstanceOf(CodexSignInLockLostError);
    } finally {
      now.mockRestore();
    }
    expect((await getUserCredentials("u-late-ok")).codexOAuthAccessToken).toBe("a1");
    await redis.del("codex-refresh-lock:u-late-ok");
  });

  test("releasing the lock never deletes one someone else took meanwhile", async () => {
    const { redis } = await import("@/lib/redis");
    const { withCodexSignInLock } = await import("./codex-oauth");
    await withCodexSignInLock("u-rel", async () => {
      await redis.set("codex-refresh-lock:u-rel", "someone-else");
    });
    expect(await redis.get("codex-refresh-lock:u-rel")).toBe("someone-else");
    await redis.del("codex-refresh-lock:u-rel");
    // Our own lock is released.
    await withCodexSignInLock("u-rel", async () => {});
    expect(await redis.get("codex-refresh-lock:u-rel")).toBeNull();
  });

  test("a refresh whose reads outlived its lock never sends the refresh token", async () => {
    const { redis } = await import("@/lib/redis");
    await createUser({ id: "u-slowread" });
    await setUserCredentials("u-slowread", EXPIRED);
    const calls = vi.fn();
    server.use(http.post(TOKEN_URL, () => { calls(); return HttpResponse.json({ access_token: "a2", refresh_token: "r2", expires_in: 864000 }); }));
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const realGet = redis.get.bind(redis);
    const get = vi.spyOn(redis, "get").mockImplementation(async (k: string) => {
      // The rescue-copy read stalls past the lease; someone else takes the lock.
      if (k.startsWith("codex-rotated:")) {
        offset += 60_000;
        await redis.set("codex-refresh-lock:u-slowread", "someone-else");
      }
      return realGet(k);
    });
    try {
      expect((await getFreshCodexCredentials(EXPIRED, "u-slowread"))?.accessToken).toBe("a1");
    } finally {
      get.mockRestore();
      now.mockRestore();
    }
    expect(calls).not.toHaveBeenCalled();
    await redis.del("codex-refresh-lock:u-slowread");
  });

  test("a request that outlived its lock leaves another refresh's unsaved copy alone", async () => {
    const { redis } = await import("@/lib/redis");
    await createUser({ id: "u-keep" });
    await setUserCredentials("u-keep", EXPIRED);
    // A stale copy matching the store (an earlier cleanup failed).
    await redis.set("codex-rotated:u-keep", JSON.stringify({ accessToken: "a1", refreshToken: "r1", expiresAt: EXPIRED.codexOAuthExpiresAt }));
    const newer = JSON.stringify({ accessToken: "b2", refreshToken: "rb2", expiresAt: NOW + 10 * HOUR });
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const realGet = redis.get.bind(redis);
    const get = vi.spyOn(redis, "get").mockImplementation(async (k: string) => {
      const v = await realGet(k);
      if (k === "codex-rotated:u-keep" && offset === 0) {
        // Our read stalls past the lease; meanwhile another request takes the
        // lock, rotates, fails to save, and keeps its new pair.
        offset += 60_000;
        await redis.set("codex-refresh-lock:u-keep", "someone-else");
        await redis.set("codex-rotated:u-keep", newer);
      }
      return v;
    });
    try {
      await getFreshCodexCredentials(EXPIRED, "u-keep");
    } finally {
      get.mockRestore();
      now.mockRestore();
    }
    expect(await redis.get("codex-rotated:u-keep")).toMatchObject({ accessToken: "b2" });
    await redis.del("codex-refresh-lock:u-keep", "codex-rotated:u-keep");
  });

  test("a kept pair isn't saved by a request that outlived its lock; the copy stays", async () => {
    const { redis } = await import("@/lib/redis");
    await createUser({ id: "u-keep2" });
    await setUserCredentials("u-keep2", EXPIRED);
    await redis.set("codex-rotated:u-keep2", JSON.stringify({ accessToken: "b2", refreshToken: "rb2", expiresAt: NOW + 10 * HOUR }));
    const realNow = Date.now.bind(Date);
    let offset = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    const realGet = redis.get.bind(redis);
    const get = vi.spyOn(redis, "get").mockImplementation(async (k: string) => {
      const v = await realGet(k);
      if (k === "codex-rotated:u-keep2" && offset === 0) {
        offset += 60_000;
        await redis.set("codex-refresh-lock:u-keep2", "someone-else");
      }
      return v;
    });
    try {
      expect((await getFreshCodexCredentials(EXPIRED, "u-keep2"))?.accessToken).toBe("b2");
    } finally {
      get.mockRestore();
      now.mockRestore();
    }
    expect((await getUserCredentials("u-keep2")).codexOAuthAccessToken).toBe("a1");
    expect(await redis.get("codex-rotated:u-keep2")).toMatchObject({ accessToken: "b2" });
    await redis.del("codex-refresh-lock:u-keep2", "codex-rotated:u-keep2");
  });

  test("a refresh that lost its lock saves nothing, and keeps the pair for the next request", async () => {
    const { redis } = await import("@/lib/redis");
    await createUser({ id: "u-lost" });
    await setUserCredentials("u-lost", EXPIRED);
    const calls = vi.fn();
    server.use(
      http.post(TOKEN_URL, async () => {
        calls();
        // Meanwhile the lock expired and someone else took it.
        await redis.set("codex-refresh-lock:u-lost", "someone-else");
        return HttpResponse.json({ access_token: "a2", refresh_token: "r2", expires_in: 864000 });
      }),
    );
    expect((await getFreshCodexCredentials(EXPIRED, "u-lost"))?.accessToken).toBe("a2");
    expect((await getUserCredentials("u-lost")).codexOAuthAccessToken).toBe("a1");
    await redis.del("codex-refresh-lock:u-lost");
    // The next request saves the kept pair without spending the refresh token again.
    expect((await getFreshCodexCredentials(EXPIRED, "u-lost"))?.accessToken).toBe("a2");
    expect((await getUserCredentials("u-lost")).codexOAuthAccessToken).toBe("a2");
    expect(calls).toHaveBeenCalledTimes(1);
  });
});
