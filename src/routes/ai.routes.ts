import { Router, type RequestHandler } from "express";
import { isAuthenticated, optionalAuth } from "../middleware/auth.middleware";
import {
  SlidingWindowStore,
  parsePositiveInt,
} from "../middleware/rateLimit.middleware";
import {
  furniture,
  furniturePhoto,
  furnitureQuota,
  roomPhoto,
} from "../controllers/ai.controller";
import {
  validateFurniturePhotoInput,
  validateFurnitureTextInput,
} from "../services/ai.service";
import { resetAiFurnitureQuota } from "../services/aiQuota.store";

const MINUTE_WINDOW_MS = 60_000;
const MINUTE_LIMIT = 10;
const DAY_WINDOW_MS = 86_400_000;
const MAX_ENTRIES = 5_000;

const minuteStore = new SlidingWindowStore(MAX_ENTRIES);
const dailyStore = new SlidingWindowStore(MAX_ENTRIES);

export function resetAiRateLimit(): void {
  minuteStore.reset();
  dailyStore.reset();
  resetAiFurnitureQuota();
}

const validateFurnitureTextMiddleware: RequestHandler = (req, _res, next) => {
  try {
    validateFurnitureTextInput((req.body as any)?.prompt);
    next();
  } catch (err) {
    next(err);
  }
};

const validateFurniturePhotoMiddleware: RequestHandler = (req, _res, next) => {
  try {
    const body = (req.body as any) ?? {};
    validateFurniturePhotoInput(body.imageDataUrl, {
      hintName: body.hintName,
      knownWidthCm: body.knownWidthCm,
      preferredCategory: body.preferredCategory,
    });
    next();
  } catch (err) {
    next(err);
  }
};

export const aiRateLimit: RequestHandler = (req, res, next) => {
  const id = req.auth?.id;
  if (!id) {
    const payload = {
      message: "Authentication required.",
      code: "AUTH_REQUIRED",
    };
    res.status(401).json({ ...payload, error: payload });
    return;
  }

  const now = Date.now();
  const minuteCheck = minuteStore.check(id, MINUTE_LIMIT, MINUTE_WINDOW_MS, now);
  if (!minuteCheck.allowed) {
    const payload = {
      message: "AI request limit exceeded.",
      code: "RATE_LIMIT_EXCEEDED",
    };
    res.setHeader("Retry-After", String(minuteCheck.retryAfterSec));
    res.status(429).json({ ...payload, error: payload });
    return;
  }

  const dailyLimit = parsePositiveInt(process.env.AI_DAILY_LIMIT, 100);
  const dailyCheck = dailyStore.check(id, dailyLimit, DAY_WINDOW_MS, now);
  if (!dailyCheck.allowed) {
    const payload = {
      message: "Daily AI request limit exceeded.",
      code: "RATE_LIMIT_EXCEEDED",
    };
    res.setHeader("Retry-After", String(dailyCheck.retryAfterSec));
    res.status(429).json({ ...payload, error: payload });
    return;
  }

  minuteStore.record(id, MINUTE_WINDOW_MS, now);
  dailyStore.record(id, DAY_WINDOW_MS, now);
  next();
};

const router = Router();
router.get("/furniture/quota", optionalAuth, furnitureQuota);
router.post(
  "/furniture",
  isAuthenticated,
  validateFurnitureTextMiddleware,
  aiRateLimit,
  furniture,
);
router.post(
  "/furniture-photo",
  isAuthenticated,
  validateFurniturePhotoMiddleware,
  aiRateLimit,
  furniturePhoto,
);
router.post("/room-photo", isAuthenticated, aiRateLimit, roomPhoto);

export default router;
