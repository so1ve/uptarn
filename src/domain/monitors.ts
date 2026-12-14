import type { SqlDatabase, SqlStatement } from "../db/index.ts";
import { httpError, readBoundedText } from "../http.ts";
import type {
  MonitorInput,
  MonitorKind,
  MonitorProbe,
  MonitorRollupBucket,
  MonitorRollups,
  MonitorSample,
} from "../shared/index.ts";
import { errorMessage, round1, unixNow } from "../shared/index.ts";
import { parseMonitorInput } from "../validation.ts";

export interface MonitorConfigFields {
  id: string;
  name: string;
  probe_from: MonitorProbe["from"];
  probe_json: string;
  public_url: string | null;
  interval_secs: number;
  failure_threshold: number | null;
  enabled: number;
  is_public: number;
  public_managed: number;
}

export const MONITOR_CONFIG_KEYS = [
  "name",
  "probe_from",
  "probe_json",
  "public_url",
  "interval_secs",
  "failure_threshold",
  "enabled",
  "is_public",
  "public_managed",
] as const satisfies readonly (keyof MonitorConfigFields)[];

export interface MonitorRow extends MonitorConfigFields {
  group_name: string | null;
  managed_by_node_id: string | null;
  muted_until: number;
  created_at: number;
}

export const parseMonitorProbe = (raw: string): MonitorProbe =>
  JSON.parse(raw) as MonitorProbe;

export type CompactMonitorSample = [
  ts: number,
  ok: 0 | 1,
  latency_ms: number | null,
];

export const MAX_MONITOR_SAMPLES = 48;

export type CompactRollupBucket = [
  ts: number,
  ok: number,
  total: number,
  ms_sum: number,
  ms_cnt: number,
];

export interface CompactRollups {
  m30?: CompactRollupBucket[];
  h6?: CompactRollupBucket[];
  d1?: CompactRollupBucket[];
}

export interface CompactMonitorRuntime {
  /**
   * Last_checked_at
   */
  c: number | null;
  /**
   * Last_status
   */
  s: "ok" | "fail" | null;
  /**
   * Last_http_status
   */
  h: number | null;
  /**
   * Last_latency_ms
   */
  l: number | null;
  /**
   * Last_error
   */
  e: string | null;
  /**
   * Compact recent samples
   */
  p: CompactMonitorSample[];
  /**
   * Compact rollup buckets
   */
  r: CompactRollups;
}

export type MonitorStateMap = Record<string, CompactMonitorRuntime>;

export const HUB_MONITOR_STATES_SQL =
  "SELECT states_json FROM monitor_states WHERE scope = 'hub'";

export function parseMonitorStateMap(
  raw: string | null | undefined,
): MonitorStateMap {
  if (!raw) {
    return {};
  }

  return JSON.parse(raw) as MonitorStateMap;
}

export const buildHubMonitorStatesUpsertStatement = (
  states: MonitorStateMap,
): SqlStatement => ({
  sql: `INSERT INTO monitor_states (scope, states_json) VALUES ('hub', ?1)
          ON CONFLICT(scope) DO UPDATE SET states_json = excluded.states_json`,
  params: [JSON.stringify(states)],
});

export function parseMonitorRuntimeSamples(
  runtime: CompactMonitorRuntime | undefined,
): MonitorSample[] {
  if (!runtime?.p || runtime.p.length === 0) {
    return [];
  }

  return runtime.p.map(([ts, ok, latency_ms]) => ({
    ts,
    ok: ok === 1,
    latency_ms,
  }));
}

const ROLLUP_SPECS = [
  { key: "m30", step: 1800, limit: 48 },
  { key: "h6", step: 21_600, limit: 28 },
  { key: "d1", step: 86_400, limit: 30 },
] as const;

function appendCompactSample(
  prev: readonly CompactMonitorSample[] | undefined,
  sample: MonitorSample,
  limit = MAX_MONITOR_SAMPLES,
): CompactMonitorSample[] {
  const next: CompactMonitorSample[] = (prev ?? []).filter(
    (s) => s[0] !== sample.ts,
  );
  next.push([sample.ts, sample.ok ? 1 : 0, sample.latency_ms]);
  next.sort((a, b) => a[0] - b[0]);

  return next.slice(-limit);
}

function appendCompactRollups(
  prev: CompactRollups | undefined,
  ts: number,
  ok: boolean,
  latencyMs: number | null,
): CompactRollups {
  const rollup: CompactRollups = prev ? { ...prev } : {};
  for (const { key, step, limit } of ROLLUP_SPECS) {
    const bucketTs = Math.floor(ts / step) * step;
    const minTs = bucketTs - (limit - 1) * step;
    const list = (rollup[key] ?? []).filter((b) => b[0] >= minTs);
    let bucket = list.find((b) => b[0] === bucketTs);
    if (!bucket) {
      bucket = [bucketTs, 0, 0, 0, 0];
      list.push(bucket);
    }
    bucket[2] += 1;
    if (ok) {
      bucket[1] += 1;
      if (latencyMs !== null) {
        bucket[3] += Math.round(latencyMs);
        bucket[4] += 1;
      }
    }
    list.sort((a, b) => a[0] - b[0]);
    rollup[key] = list.slice(-limit);
  }

  return rollup;
}

const toRollupBuckets = (
  list: readonly CompactRollupBucket[] | undefined,
): MonitorRollupBucket[] =>
  (list ?? []).map(([ts, ok, total, msSum, msCnt]) => ({
    ts,
    ok,
    total,
    avg_ms: msCnt > 0 ? Math.round(msSum / msCnt) : null,
  }));

export function parseMonitorRuntimeRollups(
  runtime: CompactMonitorRuntime | undefined,
): MonitorRollups {
  const compact = runtime?.r;

  return {
    m30: toRollupBuckets(compact?.m30),
    h6: toRollupBuckets(compact?.h6),
    d1: toRollupBuckets(compact?.d1),
  };
}

export interface ProbeResult {
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number | null;
  error: string | null;
}

export function monitorOkSummary(kind: MonitorKind, res: ProbeResult): string {
  if (kind === "http") {
    return `HTTP ${res.httpStatus ?? 200} in ${res.latencyMs ?? 0} ms`;
  }
  if (kind === "tcp") {
    return res.latencyMs === null
      ? "TCP connected"
      : `TCP connected in ${res.latencyMs} ms`;
  }

  return res.latencyMs === null ? "OK" : `OK in ${res.latencyMs} ms`;
}

export function applyMonitorProbeResult(
  prev: CompactMonitorRuntime | undefined,
  res: ProbeResult,
  now: number,
  options: { updateCheckedAt?: boolean } = {},
): CompactMonitorRuntime {
  const sampleBucketTs = Math.floor(now / 30) * 30;

  return {
    c: options.updateCheckedAt === false ? (prev?.c ?? null) : now,
    s: res.ok ? "ok" : "fail",
    h: res.httpStatus,
    l: res.latencyMs,
    e: res.error,
    p: appendCompactSample(prev?.p, {
      ts: sampleBucketTs,
      ok: res.ok,
      latency_ms: res.latencyMs,
    }),
    r: appendCompactRollups(prev?.r, now, res.ok, res.latencyMs),
  };
}

export function buildMonitorUpsertStatements(
  mon: MonitorConfigFields,
  now: number,
  managedByNodeId: string | null = null,
  groupName: string | null = null,
): SqlStatement[] {
  const statements: SqlStatement[] = [
    {
      sql: `INSERT INTO monitors
            (id, name, group_name, probe_from, probe_json, public_url, interval_secs, failure_threshold, enabled, is_public, public_managed, managed_by_node_id, sort_order, created_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, COALESCE((SELECT MAX(sort_order) + 1 FROM monitors), 0), ?13)
            ON CONFLICT(id) DO UPDATE SET
              name = excluded.name,
              group_name = CASE
                WHEN excluded.managed_by_node_id IS NULL
                THEN excluded.group_name
                ELSE monitors.group_name
              END,
              probe_from = excluded.probe_from,
              probe_json = excluded.probe_json,
              public_url = excluded.public_url,
              interval_secs = excluded.interval_secs,
              failure_threshold = CASE
                WHEN excluded.managed_by_node_id IS NULL
                THEN excluded.failure_threshold
                ELSE monitors.failure_threshold
              END,
              enabled = excluded.enabled,
              is_public = CASE
                WHEN excluded.managed_by_node_id IS NULL OR excluded.public_managed = 1
                THEN excluded.is_public
                ELSE monitors.is_public
              END,
              public_managed = excluded.public_managed,
              managed_by_node_id = excluded.managed_by_node_id`,
      params: [
        mon.id,
        mon.name,
        groupName,
        mon.probe_from,
        mon.probe_json,
        mon.public_url,
        mon.interval_secs,
        mon.failure_threshold,
        mon.enabled,
        mon.is_public,
        mon.public_managed,
        managedByNodeId,
        now,
      ],
    },
  ];
  if (mon.enabled === 0) {
    statements.push({
      sql: "DELETE FROM alert_states WHERE target_type = 'monitor' AND target_id = ?1",
      params: [mon.id],
    });
  }

  return statements;
}

export async function assertMonitorHubManaged(
  db: SqlDatabase,
  monitorId: string,
): Promise<{ probe_json: string } | null> {
  const existing = await db.first<{
    managed_by_node_id: string | null;
    probe_json: string;
  }>("SELECT managed_by_node_id, probe_json FROM monitors WHERE id = ?1", [
    monitorId,
  ]);
  if (existing?.managed_by_node_id) {
    throw httpError(
      409,
      `Monitor "${monitorId}" is managed by node "${existing.managed_by_node_id}"`,
    );
  }

  return existing ? { probe_json: existing.probe_json } : null;
}

export async function upsertMonitor(
  db: SqlDatabase,
  raw: MonitorInput | unknown,
): Promise<string> {
  const parsed = parseMonitorInput(raw);
  const existing = await assertMonitorHubManaged(db, parsed.id);
  const probe: MonitorProbe = {
    from: "hub",
    type: "http",
    url: parsed.url,
    method: parsed.method,
    expected_status_min: parsed.expected_status_min,
    expected_status_max: parsed.expected_status_max,
    expected_body: parsed.expected_body,
    timeout_ms: parsed.timeout_ms,
  };
  const probeJson = JSON.stringify(probe);
  const statements = buildMonitorUpsertStatements(
    {
      id: parsed.id,
      name: parsed.name,
      probe_from: "hub",
      probe_json: probeJson,
      public_url: parsed.public_url,
      interval_secs: parsed.interval_secs,
      failure_threshold: parsed.failure_threshold,
      enabled: parsed.enabled ? 1 : 0,
      is_public: parsed.is_public ? 1 : 0,
      public_managed: 0,
    },
    unixNow(),
    null,
    parsed.group,
  );
  if (existing && existing.probe_json !== probeJson) {
    const stateRow = await db.first<{ states_json: string }>(
      HUB_MONITOR_STATES_SQL,
    );
    const hubStates = parseMonitorStateMap(stateRow?.states_json);
    if (hubStates[parsed.id]) {
      hubStates[parsed.id] = { ...hubStates[parsed.id], c: null };
      statements.push(buildHubMonitorStatesUpsertStatement(hubStates));
    }
  }
  await db.batch(statements);

  return parsed.id;
}

export async function updateMonitor(
  db: SqlDatabase,
  monitorId: string,
  patch: {
    is_public?: boolean;
    public_url?: string | null;
    group?: string | null;
    failure_threshold?: number | null;
  },
): Promise<boolean> {
  const existing = await db.first<{
    managed_by_node_id: string | null;
    public_managed: number;
  }>("SELECT managed_by_node_id, public_managed FROM monitors WHERE id = ?1", [
    monitorId,
  ]);
  if (!existing) {
    return false;
  }
  if (patch.is_public !== undefined && existing.public_managed === 1) {
    throw httpError(
      409,
      `Monitor "${monitorId}" visibility is managed by node "${existing.managed_by_node_id}"`,
    );
  }
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (patch.is_public !== undefined) {
    params.push(patch.is_public ? 1 : 0);
    sets.push(`is_public = ?${params.length}`);
  }
  if (patch.public_url !== undefined) {
    params.push(patch.public_url);
    sets.push(`public_url = ?${params.length}`);
  }
  if (patch.group !== undefined) {
    params.push(patch.group);
    sets.push(`group_name = ?${params.length}`);
  }
  if (patch.failure_threshold !== undefined) {
    params.push(patch.failure_threshold);
    sets.push(`failure_threshold = ?${params.length}`);
  }
  params.push(monitorId);
  const res = await db.run(
    `UPDATE monitors SET ${sets.join(", ")} WHERE id = ?${params.length}`,
    params,
  );

  return res.changes > 0;
}

export async function probeMonitor(
  probe: Extract<MonitorProbe, { from: "hub" }>,
): Promise<ProbeResult> {
  const started = performance.now();
  try {
    const response = await fetch(probe.url, {
      method: probe.method,
      redirect: "follow",
      headers: { "User-Agent": "uptarn-probe/0.1" },
      signal: AbortSignal.timeout(probe.timeout_ms),
    });
    const latencyMs = round1(performance.now() - started);
    if (
      response.status < probe.expected_status_min ||
      response.status > probe.expected_status_max
    ) {
      await response.body?.cancel();

      return {
        ok: false,
        httpStatus: response.status,
        latencyMs,
        error: `HTTP ${response.status}`,
      };
    }
    if (probe.expected_body) {
      const bodyText = await readBoundedText(response, 65_536);
      if (!bodyText.includes(probe.expected_body)) {
        return {
          ok: false,
          httpStatus: response.status,
          latencyMs,
          error: `Body missing "${probe.expected_body.slice(0, 48)}"`,
        };
      }
    } else {
      await response.body?.cancel();
    }

    return { ok: true, httpStatus: response.status, latencyMs, error: null };
  } catch (error) {
    const rawError = errorMessage(error);
    const isTimeout =
      (error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")) ||
      /aborted due to timeout/i.test(rawError);
    const timeoutLabel =
      probe.timeout_ms >= 1000 && probe.timeout_ms % 1000 === 0
        ? `${probe.timeout_ms / 1000}s`
        : `${probe.timeout_ms}ms`;

    return {
      ok: false,
      httpStatus: null,
      latencyMs: round1(performance.now() - started),
      error: isTimeout ? `Timed out after ${timeoutLabel}` : rawError,
    };
  }
}
