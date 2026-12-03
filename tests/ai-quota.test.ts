jest.mock("../src/config/supabase", () => ({
  ...jest.requireActual("../src/config/supabase"),
  getSupabase: jest.fn(),
}));

import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import createApp from "../src/app";
import { getSupabase } from "../src/config/supabase";
import { resetAiRateLimit } from "../src/routes/ai.routes";
import {
  AI_FURNITURE_DAILY_LIMIT,
  AiFurnitureQuotaStore,
  LocalDurableQuotaBackend,
  SupabaseRpcQuotaBackend,
  getKstQuotaWindow,
} from "../src/services/aiQuota.store";

const app = createApp();
const samplePng = "data:image/png;base64,AA==";

function mockAuthByToken(
  tokenMap: Record<string, string>,
  rpcImpl?: jest.Mock,
) {
  const client: Record<string, unknown> = {
    auth: {
      getUser: jest.fn(async (token: string) => {
        const userId = tokenMap[token];
        if (!userId) {
          return {
            data: { user: null },
            error: { status: 401, message: "Invalid JWT" },
          };
        }
        return { data: { user: { id: userId } }, error: null };
      }),
    },
    from: jest.fn(() => {
      let currentId = "";
      const chain: {
        select: jest.Mock;
        eq: jest.Mock;
        maybeSingle: jest.Mock;
      } = {
        select: jest.fn().mockReturnThis(),
        eq: jest.fn((_col: string, val: string) => {
          currentId = val;
          return chain;
        }),
        maybeSingle: jest.fn(async () => ({
          data: {
            id: currentId,
            email: `${currentId}@test.local`,
            display_name: currentId,
            avatar: "",
            provider: "email",
            is_active: true,
            created_at: "",
            updated_at: "",
          },
          error: null,
        })),
      };
      return chain;
    }),
  };
  if (rpcImpl) {
    client.rpc = rpcImpl;
  }
  jest.mocked(getSupabase).mockReturnValue(client as any);
  return client;
}

function mockGeminiBlueprintSuccess() {
  (global as any).fetch = async (url: string) => {
    if (url.includes(":streamGenerateContent")) {
      const payload = {
        name: "오크 책상",
        category: "desk",
        material: "wood_oak",
        summary: "원목 책상",
        confidence: 0.9,
        root: { type: "table", w: 1.2, d: 0.6, h: 0.75 },
      };
      return {
        ok: true,
        status: 200,
        text: async () =>
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
          })}\n\ndata: [DONE]\n\n`,
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    name: "오크 책상",
                    category: "desk",
                    material: "wood_oak",
                    summary: "원목 책상",
                    root: { type: "table", w: 1.2, d: 0.6, h: 0.75 },
                  }),
                },
              ],
            },
          },
        ],
      }),
    };
  };
}

describe("AI furniture daily quota & auth-only enforcement", () => {
  const oldFetch = global.fetch;

  beforeEach(() => {
    process.env.GEMINI_API_KEY = "test-key";
    delete process.env.AI_FURNITURE_MODE;
    delete process.env.AI_DAILY_LIMIT;
    resetAiRateLimit();
    mockAuthByToken({
      "token-a": "user-a",
      "token-b": "user-b",
    });
    mockGeminiBlueprintSuccess();
  });

  afterEach(() => {
    global.fetch = oldFetch;
    delete process.env.GEMINI_API_KEY;
    resetAiRateLimit();
  });

  test("GET /api/ai/furniture/quota handles guest, invalid token, and authenticated user", async () => {
    const guest = await request(app).get("/api/ai/furniture/quota");
    expect(guest.status).toBe(200);
    expect(guest.body.data).toMatchObject({
      authenticated: false,
      limit: AI_FURNITURE_DAILY_LIMIT,
      used: 0,
      remaining: 0,
      timezone: "Asia/Seoul",
    });
    expect(guest.body.data.resetAt).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\+09:00$/);

    const invalid = await request(app)
      .get("/api/ai/furniture/quota")
      .set("authorization", "Bearer bad-token");
    expect(invalid.status).toBe(200);
    expect(invalid.body.data).toMatchObject({
      authenticated: false,
      limit: 3,
      used: 0,
      remaining: 0,
      timezone: "Asia/Seoul",
    });

    const authed = await request(app)
      .get("/api/ai/furniture/quota")
      .set("authorization", "Bearer token-a");
    expect(authed.status).toBe(200);
    expect(authed.body.data).toMatchObject({
      authenticated: true,
      limit: 3,
      used: 0,
      remaining: 3,
      timezone: "Asia/Seoul",
    });
  });

  test("POST /api/ai/furniture and /api/ai/furniture-photo return 401 AUTH_REQUIRED without token", async () => {
    const rText = await request(app).post("/api/ai/furniture").send({ prompt: "원목 책상" });
    expect(rText.status).toBe(401);
    expect(rText.body.code).toBe("AUTH_REQUIRED");
    expect(rText.body.error.code).toBe("AUTH_REQUIRED");

    const rPhoto = await request(app)
      .post("/api/ai/furniture-photo")
      .send({ imageDataUrl: samplePng });
    expect(rPhoto.status).toBe(401);
    expect(rPhoto.body.code).toBe("AUTH_REQUIRED");
    expect(rPhoto.body.error.code).toBe("AUTH_REQUIRED");
  });

  test("pre-LLM 400 validation errors burn 0 quota on both text and photo endpoints", async () => {
    const badText = await request(app)
      .post("/api/ai/furniture")
      .set("authorization", "Bearer token-a")
      .send({ prompt: "   " });
    expect(badText.status).toBe(400);

    const badPhoto = await request(app)
      .post("/api/ai/furniture-photo")
      .set("authorization", "Bearer token-a")
      .send({ imageDataUrl: "data:text/plain;base64,AA==" });
    expect(badPhoto.status).toBe(400);

    const q = await request(app)
      .get("/api/ai/furniture/quota")
      .set("authorization", "Bearer token-a");
    expect(q.status).toBe(200);
    expect(q.body.data.used).toBe(0);
    expect(q.body.data.remaining).toBe(3);
  });

  test("enforces shared 3/day pool across text (2) + photo (1), blocks 4th with 429 DAILY_QUOTA_EXCEEDED, and isolates User B", async () => {
    const expectedRemaining = [2, 1, 0];

    for (let i = 0; i < 2; i++) {
      const r = await request(app)
        .post("/api/ai/furniture")
        .set("authorization", "Bearer token-a")
        .send({ prompt: "원목 책상" });
      expect(r.status).toBe(200);
      expect(r.body.data.quota).toMatchObject({
        authenticated: true,
        limit: 3,
        used: i + 1,
        remaining: expectedRemaining[i],
        timezone: "Asia/Seoul",
      });
    }

    for (let i = 0; i < 1; i++) {
      const r = await request(app)
        .post("/api/ai/furniture-photo")
        .set("authorization", "Bearer token-a")
        .send({ imageDataUrl: samplePng });
      expect(r.status).toBe(200);
      expect(r.body.data.quota).toMatchObject({
        authenticated: true,
        limit: 3,
        used: 3 + i,
        remaining: expectedRemaining[2 + i],
        timezone: "Asia/Seoul",
      });
    }

    // 4th via text -> 429 DAILY_QUOTA_EXCEEDED
    const blockedText = await request(app)
      .post("/api/ai/furniture")
      .set("authorization", "Bearer token-a")
      .send({ prompt: "원목 책상" });
    expect(blockedText.status).toBe(429);
    expect(blockedText.headers["retry-after"]).toBeDefined();
    expect(Number(blockedText.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(blockedText.body.code).toBe("DAILY_QUOTA_EXCEEDED");
    expect(blockedText.body.quota).toMatchObject({
      authenticated: true,
      limit: 3,
      used: 3,
      remaining: 0,
      timezone: "Asia/Seoul",
    });
    expect(blockedText.body.error.quota).toEqual(blockedText.body.quota);

    // 4th via photo -> 429 DAILY_QUOTA_EXCEEDED
    const blockedPhoto = await request(app)
      .post("/api/ai/furniture-photo")
      .set("authorization", "Bearer token-a")
      .send({ imageDataUrl: samplePng });
    expect(blockedPhoto.status).toBe(429);
    expect(blockedPhoto.headers["retry-after"]).toBeDefined();
    expect(blockedPhoto.body.code).toBe("DAILY_QUOTA_EXCEEDED");
    expect(blockedPhoto.body.quota.remaining).toBe(0);

    // User B still has 3/3
    const userBQuota = await request(app)
      .get("/api/ai/furniture/quota")
      .set("authorization", "Bearer token-b");
    expect(userBQuota.status).toBe(200);
    expect(userBQuota.body.data).toMatchObject({
      authenticated: true,
      limit: 3,
      used: 0,
      remaining: 3,
    });
  });

  test("refunds quota on upstream 502/503/504 errors", async () => {
    const errLog = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // 503 (missing GEMINI_API_KEY)
      process.env.GEMINI_API_KEY = "";
      const r503 = await request(app)
        .post("/api/ai/furniture")
        .set("authorization", "Bearer token-a")
        .send({ prompt: "원목 책상" });
      expect(r503.status).toBe(503);

      // 502 (upstream Gemini error)
      process.env.GEMINI_API_KEY = "test-key";
      (global as any).fetch = async () => ({
        ok: false,
        status: 500,
        text: async () => "upstream boom",
      });
      const r502 = await request(app)
        .post("/api/ai/furniture")
        .set("authorization", "Bearer token-a")
        .send({ prompt: "원목 책상" });
      expect(r502.status).toBe(502);

      // 504 (AbortError timeout)
      (global as any).fetch = async () => {
        const abortErr = new Error("aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      };
      const r504 = await request(app)
        .post("/api/ai/furniture-photo")
        .set("authorization", "Bearer token-a")
        .send({ imageDataUrl: samplePng });
      expect(r504.status).toBe(504);

      const q = await request(app)
        .get("/api/ai/furniture/quota")
        .set("authorization", "Bearer token-a");
      expect(q.status).toBe(200);
      expect(q.body.data.used).toBe(0);
      expect(q.body.data.remaining).toBe(3);
    } finally {
      errLog.mockRestore();
    }
  });

  test("post-LLM 422 (isFurniture:false) keeps 1 credit consumed and includes quota", async () => {
    (global as any).fetch = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      isFurniture: false,
                      rejectionReason: "음식 사진이라 가구를 생성할 수 없어요.",
                      name: "none",
                      category: "storage",
                      material: "wood_natural",
                      summary: "not furniture",
                      confidence: 0,
                      root: { type: "carcass", w: 0.5, d: 0.5, h: 0.5 },
                    }),
                  },
                ],
              },
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
    });

    const res = await request(app)
      .post("/api/ai/furniture-photo")
      .set("authorization", "Bearer token-a")
      .send({ imageDataUrl: samplePng });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("AI_UNRELATED_IMAGE");
    expect(res.body.quota).toMatchObject({
      authenticated: true,
      limit: 3,
      used: 1,
      remaining: 2,
      timezone: "Asia/Seoul",
    });

    const q = await request(app)
      .get("/api/ai/furniture/quota")
      .set("authorization", "Bearer token-a");
    expect(q.body.data.used).toBe(1);
    expect(q.body.data.remaining).toBe(2);
  });

  test("POST /api/ai/room-photo is completely separate from the 3/day furniture quota", async () => {
    // Exhaust user-a's 3/day furniture quota
    for (let i = 0; i < 3; i++) {
      const r = await request(app)
        .post("/api/ai/furniture")
        .set("authorization", "Bearer token-a")
        .send({ prompt: "원목 책상" });
      expect(r.status).toBe(200);
    }

    // Room photo still succeeds
    (global as any).fetch = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      room: { width_m: 4, depth_m: 3, height_m: 2.5 },
                      openings: [],
                      items: [],
                      confidence: 0.9,
                    }),
                  },
                ],
              },
            },
          ],
        })}\n\n`,
    });

    const roomRes = await request(app)
      .post("/api/ai/room-photo")
      .set("authorization", "Bearer token-a")
      .send({ imageDataUrl: samplePng });
    expect(roomRes.status).toBe(200);
    expect(roomRes.body.data.confidence).toBe(0.9);

    // Also verify room-photo does not consume furniture quota for fresh User B
    const roomResB = await request(app)
      .post("/api/ai/room-photo")
      .set("authorization", "Bearer token-b")
      .send({ imageDataUrl: samplePng });
    expect(roomResB.status).toBe(200);

    const qB = await request(app)
      .get("/api/ai/furniture/quota")
      .set("authorization", "Bearer token-b");
    expect(qB.body.data.used).toBe(0);
    expect(qB.body.data.remaining).toBe(3);
  });

  test("local fallback handles PGRST202/42883, serializes concurrent calls, persists across instances, and resets at KST midnight", async () => {
    const cacheFile = path.resolve(
      __dirname,
      "../node_modules/.cache",
      `ai-furniture-quota.test.${Date.now()}.local.json`,
    );
    try {
      // 1. Primary returns PGRST202 -> transparent fallback
      const rpcMock = jest.fn().mockResolvedValue({
        data: null,
        error: { code: "PGRST202", message: "Could not find the function in the schema cache" },
      });
      mockAuthByToken({ "token-a": "user-a" }, rpcMock);

      let fakeNow = Date.parse("2026-11-30T23:59:59+09:00");
      const fallback1 = new LocalDurableQuotaBackend({ filePath: cacheFile, persistToDisk: true });
      const store1 = new AiFurnitureQuotaStore({
        primary: new SupabaseRpcQuotaBackend(),
        fallback: fallback1,
        now: () => fakeNow,
      });

      // 10 concurrent consume calls -> exactly 3 allowed, 7 denied
      const results = await Promise.all(
        Array.from({ length: 10 }, () => store1.consume("user-concurrent")),
      );
      expect(results.filter((r) => r.allowed)).toHaveLength(3);
      expect(results.filter((r) => !r.allowed)).toHaveLength(7);

      // Once fallback is activated, subsequent calls do not hit Supabase RPC again
      const rpcCallsAfterFallback = rpcMock.mock.calls.length;
      await store1.getStatus("user-concurrent");
      expect(rpcMock).toHaveBeenCalledTimes(rpcCallsAfterFallback);

      // 2. Second LocalDurableQuotaBackend instance pointing to same file sees persisted count = 3
      const fallback2 = new LocalDurableQuotaBackend({ filePath: cacheFile, persistToDisk: true });
      const store2 = new AiFurnitureQuotaStore({
        primary: new SupabaseRpcQuotaBackend(),
        fallback: fallback2,
        now: () => fakeNow,
      });
      const statusBeforeMidnight = await store2.getStatus("user-concurrent");
      expect(statusBeforeMidnight.used).toBe(3);
      expect(statusBeforeMidnight.remaining).toBe(0);
      expect(statusBeforeMidnight.resetAt).toBe("2026-12-01T00:00:00+09:00");

      const deniedBeforeMidnight = await store2.consume("user-concurrent");
      expect(deniedBeforeMidnight.allowed).toBe(false);
      expect(deniedBeforeMidnight.retryAfterSec).toBe(1);

      // 3. Advance clock by 1 second across KST midnight (23:59:59+09:00 -> 00:00:00+09:00)
      fakeNow = Date.parse("2026-12-01T00:00:00+09:00");
      const w = getKstQuotaWindow(fakeNow);
      expect(w.usageDate).toBe("2026-12-01");
      expect(w.resetAt).toBe("2026-12-02T00:00:00+09:00");

      const statusAfterMidnight = await store2.getStatus("user-concurrent");
      expect(statusAfterMidnight.used).toBe(0);
      expect(statusAfterMidnight.remaining).toBe(3);
      expect(statusAfterMidnight.resetAt).toBe("2026-12-02T00:00:00+09:00");

      const allowedAfterMidnight = await store2.consume("user-concurrent");
      expect(allowedAfterMidnight.allowed).toBe(true);
      expect(allowedAfterMidnight.quota.used).toBe(1);
      expect(allowedAfterMidnight.quota.remaining).toBe(2);
    } finally {
      await fs.promises.rm(cacheFile, { force: true }).catch(() => undefined);
    }
  });
});
