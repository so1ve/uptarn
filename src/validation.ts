import { generateRandomToken } from "./auth/index.ts";
import { httpError } from "./http.ts";
import type {
  HealthStatus,
  IncidentNoteInput,
  IncidentNotePatch,
  IncidentReportImpact,
  IncidentReportInput,
  IncidentReportStatus,
  IncidentReportUpdateInput,
  IncidentReportUpdatePatch,
  JobInput,
  JobRunStatus,
  MaintenanceInput,
  MaintenanceTarget,
  MonitorInput,
  MonitorKind,
  MonitorResult,
  NodeJobSnapshot,
  NodeMonitorSpec,
  NodeReportPayload,
  NotificationChannelName,
  SeriesUnit,
  SiteLink,
  SystemSnapshot,
  TargetType,
} from "./shared/index.ts";

const SLUG_RE = /^[a-z0-9][\w.:-]{0,63}$/i;
const STATUSES = [
  "ok",
  "warn",
  "fail",
] as const satisfies readonly HealthStatus[];
const UNITS = [
  "ms",
  "%",
  "bytes",
  "bps",
  "celsius",
  "count",
  "days",
] as const satisfies readonly SeriesUnit[];
const METHODS = ["GET", "HEAD", "POST"] as const;
const MONITOR_KINDS = [
  "http",
  "tcp",
  "exec",
] as const satisfies readonly MonitorKind[];
const MONITOR_SOURCES = ["hub", "agent"] as const;
const JOB_RUN_STATUSES = [
  "pending",
  "running",
  "ok",
  "fail",
  "overdue",
] as const satisfies readonly JobRunStatus[];
const TARGETS = [
  "node",
  "monitor",
  "job",
] as const satisfies readonly TargetType[];
const NOTIFICATION_CHANNELS = [
  "telegram",
  "matrix",
  "webhook",
] as const satisfies readonly NotificationChannelName[];
const HEADER_NAME_RE = /^[!#$%&'*+\-.^\w`|~]{1,64}$/;

function bad(msg: string): never {
  throw httpError(400, msg);
}

function asObj(val: unknown, field: string): Record<string, unknown> {
  if (typeof val !== "object" || val === null || Array.isArray(val)) {
    bad(`${field} must be an object`);
  }

  return val as Record<string, unknown>;
}

function str(val: unknown, field: string, max: number): string | undefined {
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "string") {
    bad(`${field} must be a string`);
  }

  return val.trim().slice(0, max) || undefined;
}

const reqStr = (val: unknown, field: string, max: number): string =>
  str(val, field, max) ?? bad(`${field} is required`);

function slug(val: unknown, field: string): string {
  const s = reqStr(val, field, 64);
  if (!SLUG_RE.test(s)) {
    bad(`${field} must match ${SLUG_RE.source}`);
  }

  return s;
}

function num(
  val: unknown,
  field: string,
  min?: number,
  max?: number,
): number | undefined {
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "number" || !Number.isFinite(val)) {
    bad(`${field} must be a finite number`);
  }
  if ((min !== undefined && val < min) || (max !== undefined && val > max)) {
    bad(`${field} out of range`);
  }

  return val;
}

const reqNum = (
  val: unknown,
  field: string,
  min?: number,
  max?: number,
): number => num(val, field, min, max) ?? bad(`${field} is required`);

function int(
  val: unknown,
  field: string,
  min?: number,
  max?: number,
): number | undefined {
  const n = num(val, field, min, max);

  return n === undefined ? undefined : Math.floor(n);
}

const reqInt = (
  val: unknown,
  field: string,
  min?: number,
  max?: number,
): number => int(val, field, min, max) ?? bad(`${field} is required`);

function bool(val: unknown, field: string): boolean | undefined {
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "boolean") {
    bad(`${field} must be a boolean`);
  }

  return val;
}

function oneOf<T extends string>(
  val: unknown,
  field: string,
  allowed: readonly T[],
): T | undefined {
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "string" || !allowed.includes(val as T)) {
    bad(`${field} must be one of ${allowed.join(", ")}`);
  }

  return val as T;
}

const reqOneOf = <T extends string>(
  val: unknown,
  field: string,
  allowed: readonly T[],
): T => oneOf(val, field, allowed) ?? bad(`${field} is required`);

function httpUrl(val: unknown, field: string): string | null {
  const raw = str(val, field, 512);
  if (!raw) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    bad(`${field} must be a valid HTTP(S) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    bad(`${field} protocol must be http: or https:`);
  }

  return parsed.toString();
}

function list<T>(
  raw: unknown,
  field: string,
  max: number,
  itemFn: (item: Record<string, unknown>, prefix: string) => T,
): T[] {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw) || raw.length > max) {
    bad(`${field} must be an array of at most ${max} items`);
  }

  return raw.map((el, i) =>
    itemFn(asObj(el, `${field}[${i}]`), `${field}[${i}]`),
  );
}

export function parseNodeReportPayload(raw: unknown): NodeReportPayload {
  const obj = asObj(raw, "report body");
  let system: SystemSnapshot | undefined;
  if (obj.system !== undefined && obj.system !== null) {
    const sys = asObj(obj.system, "system");
    system = {
      uptime_secs: reqInt(sys.uptime_secs, "system.uptime_secs", 0),
      cpu_pct: num(sys.cpu_pct, "system.cpu_pct", 0, 100),
      load_1m: num(sys.load_1m, "system.load_1m", 0),
      mem_used_bytes: num(sys.mem_used_bytes, "system.mem_used_bytes", 0),
      mem_total_bytes: num(sys.mem_total_bytes, "system.mem_total_bytes", 0),
      swap_used_bytes: num(sys.swap_used_bytes, "system.swap_used_bytes", 0),
      swap_total_bytes: num(sys.swap_total_bytes, "system.swap_total_bytes", 0),
      rx_bytes: num(sys.rx_bytes, "system.rx_bytes", 0),
      tx_bytes: num(sys.tx_bytes, "system.tx_bytes", 0),
    };
  }

  let monitors: NodeMonitorSpec[] | undefined;
  if (obj.monitors !== undefined && obj.monitors !== null) {
    const seenKeys = new Set<string>();
    monitors = list(obj.monitors, "monitors", 32, (m, p) => {
      const key = slug(m.key, `${p}.key`);
      if (seenKeys.has(key)) {
        bad(`${p}.key duplicate "${key}"`);
      }
      seenKeys.add(key);

      return parseNodeMonitorSpec(m, p, key);
    });
  }

  let jobs: NodeJobSnapshot[] | undefined;
  if (obj.jobs !== undefined && obj.jobs !== null) {
    const seenJobKeys = new Set<string>();
    jobs = list(obj.jobs, "jobs", 64, (j, p) => {
      const key = slug(j.key, `${p}.key`);
      if (seenJobKeys.has(key)) {
        bad(`${p}.key duplicate "${key}"`);
      }
      seenJobKeys.add(key);

      return {
        key,
        label: str(j.label, `${p}.label`, 80),
        schedule:
          j.schedule === null ? null : str(j.schedule, `${p}.schedule`, 64),
        status: reqOneOf(j.status, `${p}.status`, JOB_RUN_STATUSES),
        last_run_at:
          j.last_run_at === null
            ? null
            : int(j.last_run_at, `${p}.last_run_at`, 0),
        next_run_at:
          j.next_run_at === null
            ? null
            : int(j.next_run_at, `${p}.next_run_at`, 0),
        duration_ms:
          j.duration_ms === null
            ? null
            : int(j.duration_ms, `${p}.duration_ms`, 0),
        summary:
          j.summary === null ? null : str(j.summary, `${p}.summary`, 240),
        detail: j.detail === null ? null : str(j.detail, `${p}.detail`, 4096),
      };
    });
  }

  return {
    node_id: slug(obj.node_id, "node_id"),
    label: str(obj.label, "label", 80),
    agent_version: str(obj.agent_version, "agent_version", 40),
    interval_secs: int(obj.interval_secs, "interval_secs", 10, 86_400),
    grace_secs: int(obj.grace_secs, "grace_secs", 10, 604_800),
    is_public: bool(obj.is_public, "is_public"),
    system,
    mounts: list(obj.mounts, "mounts", 64, (m, p) => ({
      path: reqStr(m.path, `${p}.path`, 128),
      label: str(m.label, `${p}.label`, 64),
      used_bytes: reqInt(m.used_bytes, `${p}.used_bytes`, 0),
      total_bytes: reqInt(m.total_bytes, `${p}.total_bytes`, 0),
      status: reqOneOf(m.status, `${p}.status`, STATUSES),
      summary: str(m.summary, `${p}.summary`, 200),
    })),
    checks: list(obj.checks, "checks", 128, (c, p) => ({
      key: slug(c.key, `${p}.key`),
      label: reqStr(c.label, `${p}.label`, 80),
      group: str(c.group, `${p}.group`, 40),
      status: reqOneOf(c.status, `${p}.status`, STATUSES),
      summary: str(c.summary, `${p}.summary`, 240),
      detail: str(c.detail, `${p}.detail`, 2048),
    })),
    series: list(obj.series, "series", 128, (s, p) => ({
      key: slug(s.key, `${p}.key`),
      label: reqStr(s.label, `${p}.label`, 80),
      group: str(s.group, `${p}.group`, 40),
      unit: reqOneOf(s.unit, `${p}.unit`, UNITS),
      value: reqNum(s.value, `${p}.value`),
      loss_pct: num(s.loss_pct, `${p}.loss_pct`, 0, 100),
      status: oneOf(s.status, `${p}.status`, STATUSES),
      summary: str(s.summary, `${p}.summary`, 200),
    })),
    info: list(obj.info, "info", 128, (inf, p) => ({
      key: slug(inf.key, `${p}.key`),
      label: reqStr(inf.label, `${p}.label`, 80),
      group: str(inf.group, `${p}.group`, 40),
      value: reqStr(inf.value, `${p}.value`, 512),
    })),
    monitors,
    jobs,
  };
}

export function parseJobInput(raw: JobInput | unknown) {
  const obj = asObj(raw, "job input");
  const label = reqStr(obj.label, "label", 80);
  const rawKey = str(obj.key, "key", 64);
  const key = rawKey ? slug(rawKey, "key") : generateSlugId("job", label);

  return {
    key,
    label,
    schedule: str(obj.schedule, "schedule", 64) ?? null,
    interval_secs:
      int(obj.interval_secs, "interval_secs", 30, 2_592_000) ?? null,
    grace_secs: int(obj.grace_secs, "grace_secs", 30, 604_800) ?? 3600,
  };
}

export function parseJobPatch(raw: unknown): {
  label?: string;
  schedule?: string | null;
  interval_secs?: number | null;
  grace_secs?: number;
} {
  const obj = asObj(raw, "job patch");
  const label = str(obj.label, "label", 80);
  const schedule = Object.hasOwn(obj, "schedule")
    ? (str(obj.schedule, "schedule", 64) ?? null)
    : undefined;
  const intervalSecs = Object.hasOwn(obj, "interval_secs")
    ? obj.interval_secs === null
      ? null
      : int(obj.interval_secs, "interval_secs", 30, 2_592_000)
    : undefined;
  const graceSecs = int(obj.grace_secs, "grace_secs", 30, 604_800);
  if (
    label === undefined &&
    schedule === undefined &&
    intervalSecs === undefined &&
    graceSecs === undefined
  ) {
    bad(
      "At least one of label, schedule, interval_secs, or grace_secs is required",
    );
  }

  return {
    ...(label === undefined ? {} : { label }),
    ...(schedule === undefined ? {} : { schedule }),
    ...(intervalSecs === undefined ? {} : { interval_secs: intervalSecs }),
    ...(graceSecs === undefined ? {} : { grace_secs: graceSecs }),
  };
}

function generateSlugId(fallbackPrefix: string, name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const suffix = generateRandomToken("x", 4).slice(2);

  return base ? `${base}-${suffix}` : `${fallbackPrefix}-${suffix}`;
}

function parseMonitorResult(
  raw: unknown,
  prefix: string,
): MonitorResult | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  const obj = asObj(raw, prefix);
  const ok = bool(obj.ok, `${prefix}.ok`);
  if (ok === undefined) {
    bad(`${prefix}.ok is required`);
  }

  return {
    ok,
    latency_ms: num(obj.latency_ms, `${prefix}.latency_ms`, 0, 300_000) ?? null,
    http_status:
      int(obj.http_status, `${prefix}.http_status`, 100, 599) ?? null,
    error: str(obj.error, `${prefix}.error`, 256) ?? null,
  };
}

function parseNodeMonitorSpec(
  obj: Record<string, unknown>,
  prefix: string,
  key: string,
): NodeMonitorSpec {
  const from = reqOneOf(obj.from, `${prefix}.from`, MONITOR_SOURCES);
  const isPublic = bool(obj.is_public, `${prefix}.is_public`);
  const publicUrl = Object.hasOwn(obj, "public_url")
    ? httpUrl(obj.public_url, `${prefix}.public_url`)
    : undefined;

  if (from === "hub") {
    if (obj.type !== undefined && obj.type !== "http") {
      bad(`${prefix}: hub-probed monitors only support type "http"`);
    }
    const {
      id: _id,
      group: _group,
      is_public: _pub,
      public_url: _pubUrl,
      failure_threshold: _failureThreshold,
      ...spec
    } = parseMonitorInput({ ...obj, id: key });

    return {
      key,
      from: "hub",
      ...spec,
      ...(isPublic === undefined ? {} : { is_public: isPublic }),
      ...(publicUrl === undefined ? {} : { public_url: publicUrl }),
    };
  }

  const type = reqOneOf(obj.type, `${prefix}.type`, MONITOR_KINDS);
  const target =
    type === "http"
      ? (httpUrl(obj.target, `${prefix}.target`) ??
        bad(`${prefix}.target is required`))
      : type === "tcp"
        ? reqStr(obj.target, `${prefix}.target`, 256)
        : (str(obj.target, `${prefix}.target`, 256) ?? null);

  return {
    key,
    name: reqStr(obj.name, `${prefix}.name`, 80),
    from: "agent",
    type,
    target,
    ...(publicUrl === undefined ? {} : { public_url: publicUrl }),
    interval_secs: int(
      obj.interval_secs,
      `${prefix}.interval_secs`,
      10,
      86_400,
    ),
    grace_secs: int(obj.grace_secs, `${prefix}.grace_secs`, 10, 604_800),
    enabled: bool(obj.enabled, `${prefix}.enabled`) ?? true,
    ...(isPublic === undefined ? {} : { is_public: isPublic }),
    result: parseMonitorResult(obj.result, `${prefix}.result`),
  };
}

export const normalizeGroup = (val: unknown, field = "group"): string | null =>
  str(val, field, 40) ?? null;

export function parseMonitorInput(raw: MonitorInput | unknown) {
  const obj = asObj(raw, "monitor input");
  const name = reqStr(obj.name, "name", 80);
  const rawId = str(obj.id, "id", 64);
  const id = rawId ? slug(rawId, "id") : generateSlugId("mon", name);
  const url = httpUrl(obj.url, "url") ?? bad("url is required");
  const publicUrl = httpUrl(obj.public_url, "public_url");
  const expectedStatusMin =
    int(obj.expected_status_min, "expected_status_min", 100, 599) ?? 200;
  const expectedStatusMax =
    int(
      obj.expected_status_max,
      "expected_status_max",
      expectedStatusMin,
      599,
    ) ?? Math.max(299, expectedStatusMin);

  return {
    id,
    name,
    group: normalizeGroup(obj.group),
    url,
    public_url: publicUrl,
    method: reqOneOf(
      (str(obj.method, "method", 10) ?? "GET").toUpperCase(),
      "method",
      METHODS,
    ),
    expected_status_min: expectedStatusMin,
    expected_status_max: expectedStatusMax,
    expected_body: str(obj.expected_body, "expected_body", 256) ?? null,
    timeout_ms: int(obj.timeout_ms, "timeout_ms", 500, 30_000) ?? 8000,
    interval_secs: int(obj.interval_secs, "interval_secs", 30, 86_400) ?? 60,
    failure_threshold:
      obj.failure_threshold === undefined || obj.failure_threshold === null
        ? null
        : reqInt(obj.failure_threshold, "failure_threshold", 1, 10),
    enabled: bool(obj.enabled, "enabled") ?? true,
    is_public: bool(obj.is_public, "is_public") ?? true,
  };
}
export function parseCreateNodeInput(raw: unknown) {
  const obj = asObj(raw, "node input");

  return {
    id: slug(obj.id, "id"),
    label: str(obj.label, "label", 80),
    group: normalizeGroup(obj.group),
    interval_secs: int(obj.interval_secs, "interval_secs", 10, 86_400),
    grace_secs: int(obj.grace_secs, "grace_secs", 10, 604_800),
    is_public: bool(obj.is_public, "is_public") ?? false,
  };
}

export function parseOrderInput(raw: unknown): string[] {
  const { ids } = asObj(raw, "order input");
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500) {
    bad("ids must be a non-empty array of at most 500 items");
  }
  const seen = new Set<string>();

  return ids.map((id, i) => {
    const clean = slug(id, `ids[${i}]`);
    if (seen.has(clean)) {
      bad(`duplicate id "${clean}"`);
    }
    seen.add(clean);

    return clean;
  });
}

export function normalizePrimaryMount(
  val: unknown,
  field = "primary_mount",
): string | null {
  if (val === null) {
    return null;
  }
  const cleaned = str(val, field, 128);

  return !cleaned || cleaned === "sum" ? null : cleaned;
}

export function parseMonitorPatch(raw: unknown): {
  is_public?: boolean;
  public_url?: string | null;
  group?: string | null;
  failure_threshold?: number | null;
} {
  const obj = asObj(raw, "monitor patch");
  const isPublic = bool(obj.is_public, "is_public");
  const publicUrl = Object.hasOwn(obj, "public_url")
    ? httpUrl(obj.public_url, "public_url")
    : undefined;
  const group = Object.hasOwn(obj, "group")
    ? normalizeGroup(obj.group)
    : undefined;
  const failureThreshold = Object.hasOwn(obj, "failure_threshold")
    ? obj.failure_threshold === null
      ? null
      : reqInt(obj.failure_threshold, "failure_threshold", 1, 10)
    : undefined;
  if (
    isPublic === undefined &&
    publicUrl === undefined &&
    group === undefined &&
    failureThreshold === undefined
  ) {
    bad(
      "At least one of is_public, public_url, group, or failure_threshold is required",
    );
  }

  return {
    ...(isPublic === undefined ? {} : { is_public: isPublic }),
    ...(publicUrl === undefined ? {} : { public_url: publicUrl }),
    ...(group === undefined ? {} : { group }),
    ...(failureThreshold === undefined
      ? {}
      : { failure_threshold: failureThreshold }),
  };
}

export const parseTrafficResetDay = (
  val: unknown,
  field = "traffic_reset_day",
): number | undefined => int(val, field, 1, 31);

export function parseNodePatch(raw: unknown): {
  is_public?: boolean;
  primary_mount?: string | null;
  group?: string | null;
  traffic_reset_day?: number;
  grace_secs?: number;
} {
  const obj = asObj(raw, "node patch");
  const isPublic = bool(obj.is_public, "is_public");
  const primaryMount = Object.hasOwn(obj, "primary_mount")
    ? normalizePrimaryMount(obj.primary_mount)
    : undefined;
  const group = Object.hasOwn(obj, "group")
    ? normalizeGroup(obj.group)
    : undefined;
  const trafficResetDay = parseTrafficResetDay(obj.traffic_reset_day);
  const graceSecs = int(obj.grace_secs, "grace_secs", 10, 604_800);
  if (
    isPublic === undefined &&
    primaryMount === undefined &&
    group === undefined &&
    trafficResetDay === undefined &&
    graceSecs === undefined
  ) {
    bad(
      "At least one of is_public, primary_mount, group, traffic_reset_day, or grace_secs is required",
    );
  }

  return {
    ...(isPublic === undefined ? {} : { is_public: isPublic }),
    ...(primaryMount === undefined ? {} : { primary_mount: primaryMount }),
    ...(group === undefined ? {} : { group }),
    ...(trafficResetDay === undefined
      ? {}
      : { traffic_reset_day: trafficResetDay }),
    ...(graceSecs === undefined ? {} : { grace_secs: graceSecs }),
  };
}

export function parseMuteInput(raw: unknown) {
  const obj = asObj(raw, "mute input");

  return {
    target_type: reqOneOf(obj.target_type, "target_type", TARGETS),
    target_id: reqStr(obj.target_id, "target_id", 128),
    duration_secs: int(obj.duration_secs, "duration_secs", 0),
    muted_until: int(obj.muted_until, "muted_until", 0),
  };
}

export const normalizeSiteTitle = (
  val: unknown,
  field = "site_title",
): string | null => str(val, field, 60) ?? null;

export const normalizeSiteLinks = (
  raw: unknown,
  field = "site_links",
): SiteLink[] =>
  list(raw, field, 6, (item, p) => ({
    label: reqStr(item.label, `${p}.label`, 32),
    url: httpUrl(item.url, `${p}.url`) ?? bad(`${p}.url is required`),
  }));

const MAINTENANCE_TARGET_TYPES = ["node", "monitor"] as const;

function parseTargetsList(raw: unknown): MaintenanceTarget[] {
  const seen = new Set<string>();
  const targets: MaintenanceTarget[] = [];
  for (const item of list(raw, "targets", 100, (t, p) => ({
    type: reqOneOf(t.type, `${p}.type`, MAINTENANCE_TARGET_TYPES),
    id: slug(t.id, `${p}.id`),
  }))) {
    const key = `${item.type}:${item.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(item);
    }
  }

  return targets;
}

export function parseTimestampSecs(val: unknown, field: string): number {
  if (typeof val === "number") {
    return reqInt(val, field, 1);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^\d+$/.test(trimmed)) {
      return reqInt(Number(trimmed), field, 1);
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.floor(ms / 1000);
    }
  }
  bad(`${field} must be a Unix timestamp (seconds) or ISO-8601 date string`);
}

export function parseMaintenanceInput(raw: MaintenanceInput | unknown) {
  const obj = asObj(raw, "maintenance input");
  const title = reqStr(obj.title, "title", 100);
  const rawId = str(obj.id, "id", 64);
  const id = rawId ? slug(rawId, "id") : generateSlugId("maint", title);
  const body = str(obj.body, "body", 1000) ?? "";
  const startsAt = parseTimestampSecs(obj.starts_at, "starts_at");
  const endsAt = parseTimestampSecs(obj.ends_at, "ends_at");
  if (endsAt < startsAt + 60) {
    bad("ends_at must be at least 60 seconds after starts_at");
  }
  const targets = parseTargetsList(obj.targets);

  return {
    id,
    title,
    body,
    starts_at: startsAt,
    ends_at: endsAt,
    targets,
  };
}

function optionalSecretPatch(
  val: unknown,
  field: string,
  max: number,
): string | null | undefined {
  if (val === undefined) {
    return undefined;
  }
  if (val === null) {
    return null;
  }
  if (typeof val !== "string") {
    bad(`${field} must be a string or null`);
  }
  const trimmed = val.trim();
  if (!trimmed) {
    bad(`${field} must be a non-empty string or null`);
  }
  if (trimmed.length > max) {
    bad(`${field} must be at most ${max} characters`);
  }

  return trimmed;
}

function parseWebhookHeaders(
  raw: unknown,
  field: string,
): Record<string, string> | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  const obj = asObj(raw, field);
  const entries = Object.entries(obj);
  if (entries.length > 16) {
    bad(`${field} must have at most 16 entries`);
  }
  const headers: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const [rawKey, rawVal] of entries) {
    const key = rawKey.trim();
    if (!HEADER_NAME_RE.test(key)) {
      bad(`${field}: invalid header name "${rawKey}"`);
    }
    const lower = key.toLowerCase();
    if (seenLower.has(lower)) {
      bad(`${field}: duplicate header "${key}"`);
    }
    seenLower.add(lower);
    if (typeof rawVal !== "string") {
      bad(`${field}.${key} must be a string`);
    }
    if (/[\r\n]/.test(rawVal) || rawVal.length > 512) {
      bad(`${field}.${key} must be a single line of at most 512 characters`);
    }
    headers[key] = rawVal;
  }

  return headers;
}

export interface NotificationSettingsPatch {
  telegram?: {
    enabled?: boolean;
    chat_id?: string | null;
    bot_token?: string | null;
  };
  matrix?: {
    enabled?: boolean;
    homeserver?: string | null;
    room_id?: string | null;
    access_token?: string | null;
  };
  webhook?: {
    enabled?: boolean;
    url?: string | null;
    secret?: string | null;
    headers?: Record<string, string> | null;
  };
}

function parseNotificationsPatch(
  raw: unknown,
): NotificationSettingsPatch | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const obj = asObj(raw, "notifications");
  const patch: NotificationSettingsPatch = {};

  if (Object.hasOwn(obj, "telegram") && obj.telegram !== undefined) {
    const tg = asObj(obj.telegram, "notifications.telegram");
    patch.telegram = {
      enabled: bool(tg.enabled, "notifications.telegram.enabled"),
      chat_id: Object.hasOwn(tg, "chat_id")
        ? (str(tg.chat_id, "notifications.telegram.chat_id", 128) ?? null)
        : undefined,
      bot_token: Object.hasOwn(tg, "bot_token")
        ? optionalSecretPatch(
            tg.bot_token,
            "notifications.telegram.bot_token",
            256,
          )
        : undefined,
    };
  }

  if (Object.hasOwn(obj, "matrix") && obj.matrix !== undefined) {
    const mx = asObj(obj.matrix, "notifications.matrix");
    patch.matrix = {
      enabled: bool(mx.enabled, "notifications.matrix.enabled"),
      homeserver: Object.hasOwn(mx, "homeserver")
        ? (httpUrl(mx.homeserver, "notifications.matrix.homeserver")?.replace(
            /\/+$/,
            "",
          ) ?? null)
        : undefined,
      room_id: Object.hasOwn(mx, "room_id")
        ? (str(mx.room_id, "notifications.matrix.room_id", 256) ?? null)
        : undefined,
      access_token: Object.hasOwn(mx, "access_token")
        ? optionalSecretPatch(
            mx.access_token,
            "notifications.matrix.access_token",
            1024,
          )
        : undefined,
    };
  }

  if (Object.hasOwn(obj, "webhook") && obj.webhook !== undefined) {
    const wh = asObj(obj.webhook, "notifications.webhook");
    patch.webhook = {
      enabled: bool(wh.enabled, "notifications.webhook.enabled"),
      url: Object.hasOwn(wh, "url")
        ? httpUrl(wh.url, "notifications.webhook.url")
        : undefined,
      secret: Object.hasOwn(wh, "secret")
        ? optionalSecretPatch(wh.secret, "notifications.webhook.secret", 512)
        : undefined,
      headers: Object.hasOwn(wh, "headers")
        ? parseWebhookHeaders(wh.headers, "notifications.webhook.headers")
        : undefined,
    };
  }

  return patch;
}

export function parseSettingsPatch(raw: unknown) {
  const obj = asObj(raw, "settings patch");

  return {
    auto_register: bool(obj.auto_register, "auto_register"),
    rotate_enrollment_token: bool(
      obj.rotate_enrollment_token,
      "rotate_enrollment_token",
    ),
    global_muted_until: int(obj.global_muted_until, "global_muted_until", 0),
    global_mute_secs: int(obj.global_mute_secs, "global_mute_secs", 0),
    site_title: Object.hasOwn(obj, "site_title")
      ? normalizeSiteTitle(obj.site_title)
      : undefined,
    site_links: Object.hasOwn(obj, "site_links")
      ? normalizeSiteLinks(obj.site_links)
      : undefined,
    failure_threshold: Object.hasOwn(obj, "failure_threshold")
      ? obj.failure_threshold === null
        ? null
        : reqInt(obj.failure_threshold, "failure_threshold", 1, 10)
      : undefined,
    retention_days: Object.hasOwn(obj, "retention_days")
      ? obj.retention_days === null
        ? null
        : reqInt(obj.retention_days, "retention_days", 1, 365)
      : undefined,
    notifications: parseNotificationsPatch(obj.notifications),
  };
}

export function parseTestNotificationInput(raw: unknown): {
  channel?: NotificationChannelName;
} {
  const obj = asObj(raw, "test notification input");

  return {
    channel: oneOf(obj.channel, "channel", NOTIFICATION_CHANNELS),
  };
}

export function parseIncidentAckInput(raw: unknown): {
  incident_key: string;
  acknowledged: boolean;
} {
  const obj = asObj(raw, "incident ack input");
  const incidentKey = reqStr(obj.incident_key, "incident_key", 200);
  const acknowledged = bool(obj.acknowledged, "acknowledged");

  return { incident_key: incidentKey, acknowledged: acknowledged ?? true };
}

export function parseIncidentDismissInput(raw: unknown): {
  incident_key: string;
} {
  const obj = asObj(raw, "incident dismiss input");

  return { incident_key: reqStr(obj.incident_key, "incident_key", 200) };
}

export function parseDeleteIncidentHistoryInput(raw: unknown): {
  event_ids: number[];
  note_ids: string[];
} {
  const obj = asObj(raw, "delete incident history input");
  if (!Array.isArray(obj.event_ids) || obj.event_ids.length === 0) {
    bad("event_ids must be a non-empty array");
  }
  if (obj.event_ids.length > 100) {
    bad("event_ids exceeds maximum length 100");
  }
  const eventIds = [
    ...new Set(
      obj.event_ids.map((v, idx) =>
        reqInt(v, `event_ids[${idx}]`, 1, Number.MAX_SAFE_INTEGER),
      ),
    ),
  ];

  let noteIds: string[] = [];
  if (obj.note_ids !== undefined && obj.note_ids !== null) {
    if (!Array.isArray(obj.note_ids)) {
      bad("note_ids must be an array");
    }
    if (obj.note_ids.length > 100) {
      bad("note_ids exceeds maximum length 100");
    }
    noteIds = [
      ...new Set(
        obj.note_ids.map((v, idx) => reqStr(v, `note_ids[${idx}]`, 64)),
      ),
    ];
  }

  return { event_ids: eventIds, note_ids: noteIds };
}

const INCIDENT_REPORT_STATUSES = [
  "investigating",
  "identified",
  "monitoring",
  "resolved",
] as const;

const INCIDENT_REPORT_IMPACTS = ["minor", "major"] as const;

function parseOptionalReportStatus(
  val: unknown,
): IncidentReportStatus | null | undefined {
  if (val === undefined) {
    return undefined;
  }
  if (val === null || val === "") {
    return null;
  }

  return reqOneOf(val, "status", INCIDENT_REPORT_STATUSES);
}

export function parseIncidentNoteInput(raw: IncidentNoteInput | unknown) {
  const obj = asObj(raw, "incident note input");
  const incidentKey = reqStr(obj.incident_key, "incident_key", 200);
  const status = parseOptionalReportStatus(obj.status) ?? null;
  const message = reqStr(obj.message, "message", 1000);
  const isPublic = bool(obj.is_public, "is_public") ?? true;
  const createdAt =
    obj.created_at === undefined
      ? undefined
      : parseTimestampSecs(obj.created_at, "created_at");

  return {
    incident_key: incidentKey,
    status,
    message,
    is_public: isPublic,
    created_at: createdAt,
  };
}

const parseTimelineEntryPatch = (obj: Record<string, unknown>) => ({
  status: parseOptionalReportStatus(obj.status),
  message:
    obj.message === undefined
      ? undefined
      : reqStr(obj.message, "message", 1000),
  created_at:
    obj.created_at === undefined
      ? undefined
      : parseTimestampSecs(obj.created_at, "created_at"),
});

export function parseIncidentNotePatch(raw: IncidentNotePatch | unknown) {
  const obj = asObj(raw, "incident note patch");

  return {
    ...parseTimelineEntryPatch(obj),
    is_public: bool(obj.is_public, "is_public"),
  };
}

export function parseIncidentReportInput(raw: IncidentReportInput | unknown) {
  const obj = asObj(raw, "incident report input");
  const title = reqStr(obj.title, "title", 100);
  const rawId = str(obj.id, "id", 64);
  const id = rawId ? slug(rawId, "id") : generateSlugId("inc", title);
  const status: IncidentReportStatus =
    obj.status === undefined
      ? "investigating"
      : reqOneOf(obj.status, "status", INCIDENT_REPORT_STATUSES);
  const impact: IncidentReportImpact =
    obj.impact === undefined
      ? "minor"
      : reqOneOf(obj.impact, "impact", INCIDENT_REPORT_IMPACTS);
  const isPublic = bool(obj.is_public, "is_public") ?? true;
  const message = str(obj.message, "message", 1000) ?? "";
  const createdAt =
    obj.created_at === undefined
      ? undefined
      : parseTimestampSecs(obj.created_at, "created_at");
  const targets = parseTargetsList(obj.targets);

  return {
    id,
    title,
    status,
    impact,
    is_public: isPublic,
    message,
    created_at: createdAt,
    targets,
  };
}

export function parseIncidentReportUpdateInput(
  raw: IncidentReportUpdateInput | unknown,
) {
  const obj = asObj(raw, "incident report update");
  const status = parseOptionalReportStatus(obj.status) ?? null;
  const message = reqStr(obj.message, "message", 1000);
  const createdAt =
    obj.created_at === undefined
      ? undefined
      : parseTimestampSecs(obj.created_at, "created_at");

  return { status, message, created_at: createdAt };
}

export const parseIncidentReportUpdatePatch = (
  raw: IncidentReportUpdatePatch | unknown,
) => parseTimelineEntryPatch(asObj(raw, "incident report update patch"));
