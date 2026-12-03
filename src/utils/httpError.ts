import type { AiFurnitureQuotaStatus } from "../services/aiQuota.store";

export interface HttpErrorOptions {
  quota?: AiFurnitureQuotaStatus;
  retryAfterSec?: number;
}

export default class HttpError extends Error {
  statusCode: number;
  code?: string;
  quota?: AiFurnitureQuotaStatus;
  retryAfterSec?: number;

  constructor(
    statusCode: number,
    message: string,
    code?: string,
    options?: HttpErrorOptions,
  ) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
    this.quota = options?.quota;
    this.retryAfterSec = options?.retryAfterSec;
  }
}
