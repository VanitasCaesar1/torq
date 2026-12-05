import { HEX64, SLUG, isRecord } from "./guards";
import type { Platform } from "./manifest";

export const EVENT_TYPES = ["downloaded", "applied", "active", "failed", "js_error", "hook_not_run"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Reasons Torq itself produces. `reason` on an event is still a free string (at most 128 chars). */
export const FAILURE_REASONS = [
  "not_marked",
  "incompatible",
  "load_error",
  "hook_miss",
  "js_error",
  "invalid",
  "signature",
  "hash",
  "bytecode",
  "failed_before",
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

export interface LaunchEvent {
  id: string;
  type: EventType;
  /** A release id, or "embedded". */
  updateId: string;
  reason?: string;
  /** YYYY-MM-DD, UTC. */
  day: string;
}

export interface LaunchRequest {
  appId: string;
  platform: Platform;
  channel: string;
  installId: string;
  binaryVersion: string;
  frameworkId: string;
  currentUpdateId: string | null;
  failedUpdateIds: string[];
  events: LaunchEvent[];
}

/** The `ends_at` of an announcement with no end. The launch response leaves `endsAt` out for it. */
export const OPEN_ENDED = "9999-12-31T00:00:00.000Z";

/** A message for the app's users that the server sends with the launch response (dashboard.md, "Announcements"). */
export interface Announcement {
  id: string;
  title: string;
  body: string;
  /** An `https:` link. */
  url?: string;
  /** When it stops showing; left out when it has no end. */
  endsAt?: string;
}

/**
 * Fields every launch response carries. `eventsDropped` is present only when the server dropped any events.
 * `announcements` is present only when at least one announcement matches the device, newest first, at most 3.
 */
interface LaunchResponseBase {
  eventsAccepted: boolean;
  eventsDropped?: number;
  announcements?: Announcement[];
}

export type LaunchResponse =
  | ({ action: "none" } & LaunchResponseBase)
  | ({ action: "update"; manifest: string; signature: string; bundleUrl: string } & LaunchResponseBase)
  | ({ action: "rollBackToEmbedded" } & LaunchResponseBase);

export const ERROR_CODES = {
  invalid_request: 400,
  hash_mismatch: 400,
  size_mismatch: 400,
  unauthorized: 401,
  forbidden: 403,
  reauth_required: 403,
  not_found: 404,
  method_not_allowed: 405,
  duplicate_release: 409,
  rollout_decrease: 409,
  conflict: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  internal: 500,
  bad_gateway: 502,
} as const;
export type ErrorCode = keyof typeof ERROR_CODES;

export interface ApiError {
  error: ErrorCode;
  message: string;
}

export interface Release {
  seq: number;
  id: string;
  appId: string;
  platform: Platform;
  channel: string;
  frameworkId: string;
  manifest: string;
  signature: string;
  bundleSha256: string;
  bundleSize: number;
  rolloutPercent: number;
  enabled: boolean;
  /** A paused release is kept by devices that run or have staged it, and offered to no new device. */
  paused: boolean;
  message: string | null;
  createdAt: string;
  /** When a rollout, enabled or paused change last took effect; null if it never changed. */
  updatedAt: string | null;
}

export interface CreateReleaseResponse {
  release: Release;
}

export interface ListReleasesResponse {
  releases: Release[];
}

export interface PatchReleaseRequest {
  rolloutPercent?: number;
  enabled?: boolean;
  paused?: boolean;
}

export interface RollbackRequest {
  appId: string;
  platform: Platform;
  channel: string;
  to?: string;
}

export interface BinariesResponse {
  binaries: { frameworkId: string; firstSeen: string }[];
}

export interface InsightsRow {
  releaseId: string;
  day: string;
  event: string;
  reason: string;
  count: number;
}

export interface InsightsResponse {
  rows: InsightsRow[];
}

export interface HealthResponse {
  ok: true;
  version: string;
  /** The highest migration number the Worker was built with. A v4.1 server leaves it out, which counts as 2. */
  schema?: number;
}

export const LIMITS = {
  maxString: 128,
  maxBinaryVersion: 64,
  maxFailedUpdateIds: 50,
  maxEvents: 40,
} as const;

export class ValidationError extends Error {
  override name = "ValidationError";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function str(obj: Record<string, unknown>, key: string, max: number, where: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new ValidationError(`${where}${key} must be a string of 1 to ${max} characters`);
  }
  return value;
}

function matching(obj: Record<string, unknown>, key: string, pattern: RegExp, where: string): string {
  const value = str(obj, key, LIMITS.maxString, where);
  if (!pattern.test(value)) throw new ValidationError(`${where}${key} has an invalid format`);
  return value;
}

function validDay(day: string): boolean {
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

function validateEvent(raw: unknown, index: number): LaunchEvent {
  const where = `events[${index}].`;
  if (!isRecord(raw)) throw new ValidationError(`events[${index}] must be an object`);
  const id = matching(raw, "id", UUID, where);
  const type = raw.type;
  if (!EVENT_TYPES.includes(type as EventType)) {
    throw new ValidationError(`${where}type is not a known event type`);
  }
  const updateId = str(raw, "updateId", LIMITS.maxString, where);
  if (updateId !== "embedded" && !UUID.test(updateId)) {
    throw new ValidationError(`${where}updateId must be a UUID or "embedded"`);
  }
  const day = matching(raw, "day", DAY, where);
  if (!validDay(day)) throw new ValidationError(`${where}day is not a valid date`);
  const event: LaunchEvent = { id, type: type as EventType, updateId, day };
  // An empty or null reason counts as no reason, so a device that writes one
  // does not get every later launch rejected with 400.
  if (raw.reason !== undefined && raw.reason !== null && raw.reason !== "") {
    event.reason = str(raw, "reason", LIMITS.maxString, where);
  }
  return event;
}

export interface ParsedLaunchRequest {
  request: LaunchRequest;
  /** Events that failed validation, plus events past the first `LIMITS.maxEvents` of a longer array. */
  eventsDropped: number;
}

/** Validates a `POST /v1/launch` body, ignoring invalid events. See `parseLaunchRequest`. */
export function validateLaunchRequest(body: unknown): LaunchRequest {
  return parseLaunchRequest(body).request;
}

/** The fields a launch and a feedback report both open with, under the same rules. */
function identity(
  body: Record<string, unknown>,
): Pick<LaunchRequest, "appId" | "platform" | "channel" | "installId" | "binaryVersion"> {
  const appId = matching(body, "appId", SLUG, "");
  const platform = body.platform;
  if (platform !== "ios" && platform !== "android") {
    throw new ValidationError('platform must be "ios" or "android"');
  }
  const channel = matching(body, "channel", SLUG, "");
  const installId = matching(body, "installId", UUID, "");
  const binaryVersion = str(body, "binaryVersion", LIMITS.maxBinaryVersion, "");
  return { appId, platform, channel, installId, binaryVersion };
}

/** The release the device runs: a UUID, or null for the store build. */
function updateIdOrNull(value: unknown): string | null {
  if (value !== null && (typeof value !== "string" || !UUID.test(value))) {
    throw new ValidationError("currentUpdateId must be a UUID or null");
  }
  return value;
}

/**
 * Validates a `POST /v1/launch` body. Throws `ValidationError` naming the first bad top-level field.
 * Each event is checked on its own: an invalid one is dropped, and only the first `LIMITS.maxEvents`
 * of a longer array are kept. Neither case throws.
 */
export function parseLaunchRequest(body: unknown): ParsedLaunchRequest {
  if (!isRecord(body)) throw new ValidationError("body must be an object");
  const { appId, platform, channel, installId, binaryVersion } = identity(body);
  const frameworkId = matching(body, "frameworkId", HEX64, "");

  const currentUpdateId = updateIdOrNull(body.currentUpdateId);

  const failed = body.failedUpdateIds;
  if (!Array.isArray(failed) || failed.length > LIMITS.maxFailedUpdateIds) {
    throw new ValidationError(`failedUpdateIds must be an array of at most ${LIMITS.maxFailedUpdateIds} UUIDs`);
  }
  const failedUpdateIds = failed.map((item, i) => {
    if (typeof item !== "string" || !UUID.test(item)) {
      throw new ValidationError(`failedUpdateIds[${i}] must be a UUID`);
    }
    return item;
  });

  const rawEvents = body.events;
  if (!Array.isArray(rawEvents)) throw new ValidationError("events must be an array");
  const kept = rawEvents.slice(0, LIMITS.maxEvents);
  let eventsDropped = rawEvents.length - kept.length;
  const events: LaunchEvent[] = [];
  kept.forEach((raw, i) => {
    try {
      events.push(validateEvent(raw, i));
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      eventsDropped += 1;
    }
  });

  return {
    request: { appId, platform, channel, installId, binaryVersion, frameworkId, currentUpdateId, failedUpdateIds, events },
    eventsDropped,
  };
}

// ---- Feedback (dashboard.md, "Feedback (PR 21)") ----------------------------------------------------------------------

export const FEEDBACK_LIMITS = {
  message: 4000,
  email: 254,
  screen: 128,
  locale: 35,
  os: 64,
  model: 64,
  /** A screenshot: 1.5 MiB. */
  screenshotBytes: 1_572_864,
  /** The whole multipart body: 1.6 MiB, which leaves the screenshot room for the report and the multipart framing. */
  bodyBytes: 1_677_722,
} as const;

/** The `report` part of `POST /v1/feedback`. Optional text fields the app leaves out, null or empty are null. */
export interface FeedbackReport {
  appId: string;
  platform: Platform;
  channel: string;
  installId: string;
  binaryVersion: string;
  currentUpdateId: string | null;
  message: string;
  email: string | null;
  screen: string | null;
  locale: string | null;
  os: string | null;
  model: string | null;
}

/** `200` from `POST /v1/feedback`. The app keeps `replyToken` to read the team's replies. */
export interface FeedbackResponse {
  number: number;
  replyToken: string;
}

/** `GET /v1/feedback/replies`: the one report the token belongs to. */
export interface FeedbackRepliesResponse {
  number: number;
  state: "open" | "acknowledged" | "resolved";
  messages: { from: "team" | "you"; body: string; at: string }[];
}

function text(obj: Record<string, unknown>, key: string, max: number): string | null {
  const value = obj[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > max) {
    throw new ValidationError(`${key} must be a string of at most ${max} characters`);
  }
  return value;
}

/**
 * Validates the `report` JSON of `POST /v1/feedback`. Throws `ValidationError` naming the first bad field. The app id,
 * platform, channel, install id, binary version and current update id follow the launch request's rules.
 */
export function parseFeedbackReport(body: unknown): FeedbackReport {
  if (!isRecord(body)) throw new ValidationError("report must be an object");
  const id = identity(body);
  const currentUpdateId = updateIdOrNull(body.currentUpdateId ?? null);
  const message = text(body, "message", FEEDBACK_LIMITS.message);
  if (!message?.trim()) {
    throw new ValidationError(`message must be 1 to ${FEEDBACK_LIMITS.message} characters`);
  }
  const optional = (key: "email" | "screen" | "locale" | "os" | "model") => text(body, key, FEEDBACK_LIMITS[key]);
  return {
    ...id,
    currentUpdateId,
    message,
    email: optional("email"),
    screen: optional("screen"),
    locale: optional("locale"),
    os: optional("os"),
    model: optional("model"),
  };
}
