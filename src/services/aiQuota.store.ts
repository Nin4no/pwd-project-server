import fs from "node:fs";
import path from "node:path";
import { getSupabase } from "../config/supabase";
import HttpError from "../utils/httpError";

export const AI_FURNITURE_DAILY_LIMIT = 3;

const KST_OFFSET_MS = 9 * 3600 * 1000;
const DAY_MS = 86_400_000;

export interface AiFurnitureQuotaStatus {
  authenticated: boolean;
  limit: number;
  used: number;
  remaining: number;
  resetAt: string;
  timezone: "Asia/Seoul";
}

export interface KstQuotaWindow {
  usageDate: string;
  resetAt: string;
  resetAtEpochMs: number;
  retryAfterSec: number;
}

export interface QuotaBackendResult {
  used: number;
  remaining: number;
  limit: number;
}

export interface QuotaConsumeBackendResult extends QuotaBackendResult {
  allowed: boolean;
}

export interface QuotaConsumeResult {
  allowed: boolean;
  quota: AiFurnitureQuotaStatus;
  usageDate: string;
  retryAfterSec: number;
}

export interface QuotaBackend {
  get(userId: string, usageDate: string, limit: number): Promise<QuotaBackendResult>;
  consume(userId: string, usageDate: string, limit: number): Promise<QuotaConsumeBackendResult>;
  refund(userId: string, usageDate: string, limit: number): Promise<QuotaBackendResult>;
}

export class QuotaSchemaUnavailableError extends Error {
  constructor(message = "AI furniture quota RPC/table is unavailable.") {
    super(message);
    this.name = "QuotaSchemaUnavailableError";
  }
}

export function getKstQuotaWindow(nowMs = Date.now()): KstQuotaWindow {
  const kstMs = nowMs + KST_OFFSET_MS;
  const usageDate = new Date(kstMs).toISOString().slice(0, 10);
  const nextKstShiftedMs = (Math.floor(kstMs / DAY_MS) + 1) * DAY_MS;
  const resetAtEpochMs = nextKstShiftedMs - KST_OFFSET_MS;
  const resetAt = `${new Date(nextKstShiftedMs).toISOString().slice(0, 19)}+09:00`;
  const retryAfterSec = Math.max(1, Math.ceil((resetAtEpochMs - nowMs) / 1000));
  return { usageDate, resetAt, resetAtEpochMs, retryAfterSec };
}

function resolveServerRoot(): string {
  const twoUp = path.resolve(__dirname, "../..");
  if (fs.existsSync(path.join(twoUp, "package.json"))) {
    return twoUp;
  }
  return path.resolve(__dirname, "../../..");
}

function defaultLocalQuotaFilePath(): string {
  const envPath = process.env.AI_FURNITURE_QUOTA_FILE?.trim();
  if (envPath) return envPath;
  return path.join(
    resolveServerRoot(),
    "node_modules",
    ".cache",
    "ai-furniture-quota.local.json",
  );
}

const SCHEMA_UNAVAILABLE_CODES = new Set(["PGRST202", "42883", "42P01"]);
const SCHEMA_UNAVAILABLE_PATTERN =
  /Could not find the function|ai_furniture_daily_usage.*does not exist|schema cache/i;

function isSchemaUnavailableError(error: { code?: string; message?: string }): boolean {
  if (error.code && SCHEMA_UNAVAILABLE_CODES.has(error.code)) {
    return true;
  }
  if (typeof error.message === "string" && SCHEMA_UNAVAILABLE_PATTERN.test(error.message)) {
    return true;
  }
  return false;
}

export class SupabaseRpcQuotaBackend implements QuotaBackend {
  private getRpcClient() {
    const db = getSupabase() as unknown as {
      rpc?: (
        fn: string,
        args: Record<string, unknown>,
      ) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
    };
    if (!db || typeof db.rpc !== "function") {
      throw new QuotaSchemaUnavailableError("Supabase client does not expose rpc().");
    }
    return db;
  }

  private async callRpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const db = this.getRpcClient();
    const { data, error } = await db.rpc!(fn, args);
    if (error) {
      if (isSchemaUnavailableError(error)) {
        throw new QuotaSchemaUnavailableError(error.message || error.code || "RPC unavailable");
      }
      console.error("[AiQuota] Supabase RPC failed", fn, error.code ?? "", error.message ?? "");
      throw new HttpError(503, "AI 사용 한도를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.");
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row !== "object") {
      throw new HttpError(503, "AI 사용 한도를 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.");
    }
    return row as T;
  }

  async get(userId: string, usageDate: string, limit: number): Promise<QuotaBackendResult> {
    const row = await this.callRpc<{ used: number; remaining: number; quota_limit: number }>(
      "get_ai_furniture_daily_quota",
      { p_user_id: userId, p_usage_date: usageDate, p_limit: limit },
    );
    const used = Math.max(0, Number(row.used) || 0);
    const quotaLimit = Math.max(0, Number(row.quota_limit) || limit);
    return {
      used,
      remaining: Math.max(0, Number(row.remaining ?? quotaLimit - used)),
      limit: quotaLimit,
    };
  }

  async consume(
    userId: string,
    usageDate: string,
    limit: number,
  ): Promise<QuotaConsumeBackendResult> {
    const row = await this.callRpc<{
      allowed: boolean;
      used: number;
      remaining: number;
      quota_limit: number;
    }>("consume_ai_furniture_daily_quota", {
      p_user_id: userId,
      p_usage_date: usageDate,
      p_limit: limit,
    });
    const used = Math.max(0, Number(row.used) || 0);
    const quotaLimit = Math.max(0, Number(row.quota_limit) || limit);
    return {
      allowed: Boolean(row.allowed),
      used,
      remaining: Math.max(0, Number(row.remaining ?? quotaLimit - used)),
      limit: quotaLimit,
    };
  }

  async refund(userId: string, usageDate: string, limit: number): Promise<QuotaBackendResult> {
    const row = await this.callRpc<{ used: number; remaining: number; quota_limit: number }>(
      "refund_ai_furniture_daily_quota",
      { p_user_id: userId, p_usage_date: usageDate, p_limit: limit },
    );
    const used = Math.max(0, Number(row.used) || 0);
    const quotaLimit = Math.max(0, Number(row.quota_limit) || limit);
    return {
      used,
      remaining: Math.max(0, Number(row.remaining ?? quotaLimit - used)),
      limit: quotaLimit,
    };
  }
}

type PersistedQuotaMap = Record<string, Record<string, number>>;

export class LocalDurableQuotaBackend implements QuotaBackend {
  private readonly filePath: string;
  private readonly persistToDisk: boolean;
  private readonly usageByDate = new Map<string, Map<string, number>>();
  private readonly userLocks = new Map<string, Promise<unknown>>();
  private flushChain: Promise<void> = Promise.resolve();
  private loaded = false;

  constructor(opts?: { filePath?: string; persistToDisk?: boolean }) {
    const hasExplicitFile = typeof opts?.filePath === "string" && opts.filePath.trim().length > 0;
    this.filePath = hasExplicitFile ? opts!.filePath!.trim() : defaultLocalQuotaFilePath();
    this.persistToDisk =
      opts?.persistToDisk ?? (hasExplicitFile ? true : process.env.NODE_ENV !== "test");
  }

  private ensureLoadedSync(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.persistToDisk) return;
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedQuotaMap;
      if (!parsed || typeof parsed !== "object") return;
      for (const [dateKey, users] of Object.entries(parsed)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !users || typeof users !== "object") continue;
        const userMap = new Map<string, number>();
        for (const [uid, count] of Object.entries(users)) {
          const n = Number(count);
          if (Number.isFinite(n) && n > 0) {
            userMap.set(uid, Math.floor(n));
          }
        }
        if (userMap.size > 0) {
          this.usageByDate.set(dateKey, userMap);
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        console.error("[AiQuota] Failed to load local quota cache", error);
      }
    }
  }

  private pruneOldDates(referenceDate: string): void {
    const refMs = Date.parse(`${referenceDate}T00:00:00Z`);
    if (!Number.isFinite(refMs)) return;
    const cutoffMs = refMs - 2 * DAY_MS;
    for (const dateKey of this.usageByDate.keys()) {
      const keyMs = Date.parse(`${dateKey}T00:00:00Z`);
      if (Number.isFinite(keyMs) && keyMs < cutoffMs) {
        this.usageByDate.delete(dateKey);
      }
    }
  }

  private snapshotJson(): string {
    const out: PersistedQuotaMap = {};
    for (const [dateKey, userMap] of this.usageByDate.entries()) {
      const entries: Record<string, number> = {};
      for (const [uid, count] of userMap.entries()) {
        if (count > 0) entries[uid] = count;
      }
      if (Object.keys(entries).length > 0) {
        out[dateKey] = entries;
      }
    }
    return JSON.stringify(out);
  }

  private persist(referenceDate: string): Promise<void> {
    if (!this.persistToDisk) return Promise.resolve();
    this.pruneOldDates(referenceDate);
    const payload = this.snapshotJson();
    const nextFlush = this.flushChain.then(async () => {
      const dir = path.dirname(this.filePath);
      await fs.promises.mkdir(dir, { recursive: true });
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random()
        .toString(36)
        .slice(2, 8)}.tmp`;
      await fs.promises.writeFile(tmpPath, payload, "utf8");
      await fs.promises.rename(tmpPath, this.filePath);
    });
    this.flushChain = nextFlush.catch((error) => {
      console.error("[AiQuota] Failed to persist local quota cache", error);
    });
    return nextFlush;
  }

  private withUserLock<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.userLocks.get(userId) ?? Promise.resolve();
    const run = prev.then(task, task);
    const cleanup = run.finally(() => {
      if (this.userLocks.get(userId) === cleanup) {
        this.userLocks.delete(userId);
      }
    });
    this.userLocks.set(userId, cleanup);
    return run;
  }

  async get(userId: string, usageDate: string, limit: number): Promise<QuotaBackendResult> {
    return this.withUserLock(userId, async () => {
      this.ensureLoadedSync();
      const used = this.usageByDate.get(usageDate)?.get(userId) ?? 0;
      return {
        used,
        remaining: Math.max(0, limit - used),
        limit,
      };
    });
  }

  async consume(
    userId: string,
    usageDate: string,
    limit: number,
  ): Promise<QuotaConsumeBackendResult> {
    return this.withUserLock(userId, async () => {
      this.ensureLoadedSync();
      let userMap = this.usageByDate.get(usageDate);
      if (!userMap) {
        userMap = new Map<string, number>();
        this.usageByDate.set(usageDate, userMap);
      }
      const current = userMap.get(userId) ?? 0;
      if (current >= limit) {
        return {
          allowed: false,
          used: current,
          remaining: 0,
          limit,
        };
      }
      const nextUsed = current + 1;
      userMap.set(userId, nextUsed);
      await this.persist(usageDate);
      return {
        allowed: true,
        used: nextUsed,
        remaining: Math.max(0, limit - nextUsed),
        limit,
      };
    });
  }

  async refund(userId: string, usageDate: string, limit: number): Promise<QuotaBackendResult> {
    return this.withUserLock(userId, async () => {
      this.ensureLoadedSync();
      const userMap = this.usageByDate.get(usageDate);
      const current = userMap?.get(userId) ?? 0;
      const nextUsed = Math.max(0, current - 1);
      if (userMap) {
        if (nextUsed === 0) {
          userMap.delete(userId);
        } else {
          userMap.set(userId, nextUsed);
        }
        await this.persist(usageDate);
      }
      return {
        used: nextUsed,
        remaining: Math.max(0, limit - nextUsed),
        limit,
      };
    });
  }

  reset(): void {
    this.usageByDate.clear();
    this.userLocks.clear();
    this.loaded = !this.persistToDisk;
  }
}

export class AiFurnitureQuotaStore {
  private readonly primary: QuotaBackend;
  private readonly fallback: LocalDurableQuotaBackend;
  private readonly limit: number;
  private readonly now: () => number;
  private useLocalFallback = false;

  constructor(opts?: {
    primary?: QuotaBackend;
    fallback?: LocalDurableQuotaBackend;
    limit?: number;
    now?: () => number;
  }) {
    this.primary = opts?.primary ?? new SupabaseRpcQuotaBackend();
    this.fallback = opts?.fallback ?? new LocalDurableQuotaBackend();
    this.limit = opts?.limit ?? AI_FURNITURE_DAILY_LIMIT;
    this.now = opts?.now ?? (() => Date.now());
  }

  private toStatus(
    authenticated: boolean,
    result: QuotaBackendResult,
    resetAt: string,
  ): AiFurnitureQuotaStatus {
    return {
      authenticated,
      limit: result.limit,
      used: result.used,
      remaining: authenticated ? Math.max(0, result.remaining) : 0,
      resetAt,
      timezone: "Asia/Seoul",
    };
  }

  private async runWithFallback<T>(op: (backend: QuotaBackend) => Promise<T>): Promise<T> {
    if (this.useLocalFallback) {
      return op(this.fallback);
    }
    try {
      return await op(this.primary);
    } catch (error) {
      if (error instanceof QuotaSchemaUnavailableError) {
        this.useLocalFallback = true;
        return op(this.fallback);
      }
      throw error;
    }
  }

  getGuestStatus(): AiFurnitureQuotaStatus {
    const window = getKstQuotaWindow(this.now());
    return {
      authenticated: false,
      limit: this.limit,
      used: 0,
      remaining: 0,
      resetAt: window.resetAt,
      timezone: "Asia/Seoul",
    };
  }

  async getStatus(userId: string): Promise<AiFurnitureQuotaStatus> {
    const window = getKstQuotaWindow(this.now());
    const result = await this.runWithFallback((b) =>
      b.get(userId, window.usageDate, this.limit),
    );
    return this.toStatus(true, result, window.resetAt);
  }

  async consume(userId: string): Promise<QuotaConsumeResult> {
    const window = getKstQuotaWindow(this.now());
    const result = await this.runWithFallback((b) =>
      b.consume(userId, window.usageDate, this.limit),
    );
    return {
      allowed: result.allowed,
      quota: this.toStatus(true, result, window.resetAt),
      usageDate: window.usageDate,
      retryAfterSec: window.retryAfterSec,
    };
  }

  async refund(userId: string, usageDate: string): Promise<AiFurnitureQuotaStatus> {
    const window = getKstQuotaWindow(this.now());
    const result = await this.runWithFallback((b) =>
      b.refund(userId, usageDate, this.limit),
    );
    return this.toStatus(true, result, window.resetAt);
  }

  reset(): void {
    this.useLocalFallback = false;
    this.fallback.reset();
  }
}

export const aiFurnitureQuotaStore = new AiFurnitureQuotaStore();

export function resetAiFurnitureQuota(): void {
  aiFurnitureQuotaStore.reset();
}
