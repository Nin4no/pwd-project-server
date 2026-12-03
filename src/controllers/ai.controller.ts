import asyncHandler from "../utils/asyncHandler";
import HttpError from "../utils/httpError";
import * as service from "../services/ai.service";
import {
  aiFurnitureQuotaStore,
  type AiFurnitureQuotaStatus,
} from "../services/aiQuota.store";

async function withFurnitureQuota<T extends object>(
  userId: string,
  run: () => Promise<T>,
): Promise<T & { quota: AiFurnitureQuotaStatus }> {
  const reserved = await aiFurnitureQuotaStore.consume(userId);
  if (!reserved.allowed) {
    throw new HttpError(
      429,
      "오늘 AI 가구 생성 한도(3회)를 모두 사용했어요. 내일 0시(KST)에 다시 충전돼요.",
      "DAILY_QUOTA_EXCEEDED",
      {
        quota: reserved.quota,
        retryAfterSec: reserved.retryAfterSec,
      },
    );
  }

  try {
    const result = await run();
    return { ...result, quota: reserved.quota };
  } catch (err) {
    if (err instanceof HttpError && err.statusCode >= 400 && err.statusCode < 500) {
      err.quota = reserved.quota;
      throw err;
    }
    try {
      await aiFurnitureQuotaStore.refund(userId, reserved.usageDate);
    } catch (refundErr) {
      console.error("[AiQuota] Failed to refund quota after upstream error", refundErr);
    }
    throw err;
  }
}

export const furnitureQuota = asyncHandler(async (req, res) => {
  if (!req.auth) {
    res.json({ data: aiFurnitureQuotaStore.getGuestStatus() });
    return;
  }
  const quota = await aiFurnitureQuotaStore.getStatus(req.auth.id);
  res.json({ data: quota });
});

export const furniture = asyncHandler(async (req, res) => {
  if (!req.auth) {
    throw new HttpError(401, "로그인이 필요합니다.", "AUTH_REQUIRED");
  }
  const data = await withFurnitureQuota(req.auth.id, async () => {
    const { retries: _retries, ...result } = await service.createFurniture(
      (req.body as any)?.prompt,
    );
    return result;
  });
  res.json({ data });
});

export const roomPhoto = asyncHandler(async (req, res) => {
  const body = req.body as any;
  res.json({
    data: await service.analyzeRoom(body?.imageDataUrl, body?.calibration),
  });
});

export const furniturePhoto = asyncHandler(async (req, res) => {
  if (!req.auth) {
    throw new HttpError(401, "로그인이 필요합니다.", "AUTH_REQUIRED");
  }
  const body = req.body as any;
  const data = await withFurnitureQuota(req.auth.id, () =>
    service.analyzeFurniturePhoto(body?.imageDataUrl, {
      hintName: body?.hintName,
      knownWidthCm: body?.knownWidthCm,
      preferredCategory: body?.preferredCategory,
    }),
  );
  res.json({ data });
});
