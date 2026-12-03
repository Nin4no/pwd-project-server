import type { ErrorRequestHandler } from "express";
import HttpError from "../utils/httpError";

const errorHandler: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  const error =
    err instanceof Error ? err : new Error("Internal server error.");
  const status =
    "statusCode" in error && typeof error.statusCode === "number"
      ? error.statusCode
      : "status" in error && typeof error.status === "number" && error.status >= 400 && error.status < 500
        ? error.status
        : 500;

  let message: string;
  if (status >= 500 && !(err instanceof HttpError)) {
    console.error("[ServerError]", error);
    message = "Internal server error.";
  } else {
    message = error.message;
  }

  if (err instanceof HttpError && err.retryAfterSec !== undefined) {
    res.setHeader("Retry-After", String(err.retryAfterSec));
  }

  const code = err instanceof HttpError && err.code ? err.code : undefined;
  const quota = err instanceof HttpError && err.quota ? err.quota : undefined;
  const payload = {
    message,
    ...(code ? { code } : {}),
    ...(quota ? { quota } : {}),
  };

  res.status(status).json({
    ...payload,
    error: payload,
  });
};

export default errorHandler;
