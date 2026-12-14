import manifest from "../../package.json" with { type: "json" };
import { hasPasswordLogin, publicNodeKey } from "../auth/index.ts";
import type { LoadedConfig } from "../config.ts";
import type { SqlDatabase } from "../db/index.ts";
import type {
  AlertEventSummary,
  CheckSnapshot,
  DashboardSnapshot,
  IncidentSummary,
  InfoSnapshot,
  JobSummary,
  MonitorKind,
  MonitorSummary,
  MountSnapshot,
  NodeHistoryResponse,
  NodeSummary,
  PasskeySummary,
  PublicIncidentSummary,
  PublicStatusSnapshot,
  SeriesPoint,
  SeriesSnapshot,
  SystemSnapshot,
} from "../shared/index.ts";
import {
  memPercent,
  round1,
  summarizeDisk,
  unixNow,
  worstHealthStatus,
} from "../shared/index.ts";
import type { IncidentNoteRow, IncidentReportRow } from "./incident-reports.ts";
import {
  buildPublicIncidentReports,
  toIncidentNoteSummary,
  toIncidentReportSummary,
} from "./incident-reports.ts";
import type { JobRow } from "./jobs.ts";
import { jobNextDueAt, jobOverallStatus } from "./jobs.ts";
import type { MaintenanceRow } from "./maintenances.ts";
import {
  buildPublicMaintenances,
  toMaintenanceSummary,
} from "./maintenances.ts";
import type {
  CompactMonitorRuntime,
  MonitorRow,
  MonitorStateMap,
} from "./monitors.ts";
import {
  HUB_MONITOR_STATES_SQL,
  parseMonitorProbe,
  parseMonitorRuntimeRollups,
  parseMonitorRuntimeSamples,
  parseMonitorStateMap,
} from "./monitors.ts";
import type { RecentSampleEntry } from "./nodes.ts";
import {
  parseNodeSpark,
  parseRecentSamples,
  trafficPeriodStart,
} from "./nodes.ts";
import type { SettingRow } from "./settings.ts";
import {
  SELECT_SETTINGS_SQL,
  buildChannelsFlags,
  parseRuntimeSettings,
} from "./settings.ts";

interface NodeCoreRow {
  id: string;
  label: string;
  group_name: string | null;
  interval_secs: number;
  grace_secs: number;
  last_seen_at: number | null;
  system_json: string | null;
  mounts_json: string;
  checks_json: string;
  series_json: string;
  spark_json: string;
  primary_mount: string | null;
}

interface SnapshotNodeRow extends NodeCoreRow {
  is_public: number;
  public_managed: number;
  grace_managed: number;
  muted_until: number;
  created_at: number;
  prev_net_at: number | null;
  rx_bps: number | null;
  tx_bps: number | null;
  month_rx_bytes: number;
  month_tx_bytes: number;
  traffic_reset_day: number;
  traffic_period_start: number;
  info_json: string;
  monitor_states_json: string;
  agent_version: string | null;
}

interface RawNodeSample {
  ts: number;
  values_json: string;
}

const MAX_DETAIL_POINTS = 72;
const BUILTIN_SERIES_KEYS = [
  "_cpu",
  "_mem",
  "_load",
  "_rx_bps",
  "_tx_bps",
] as const;
const PUBLIC_SPARK_KEYS = new Set<string>(["_cpu", "_mem"]);

interface PublicAlertStateRow {
  incident_key: string;
  target_type: "monitor" | "node";
  target_id: string;
  opened_at: number | null;
  last_changed_at: number;
  last_summary: string;
}

interface PublicAlertEventRow {
  incident_key: string;
  target_type: "monitor" | "node";
  target_id: string;
  kind: "firing" | "resolved";
  summary: string;
  created_at: number;
}

function sanitizePublicReason(
  targetType: "monitor" | "node",
  summary: string,
  probeType?: MonitorKind,
): string {
  if (targetType === "node") {
    return "Offline";
  }
  const httpMatch = /^HTTP (\d{3})\b/.exec(summary);
  if (httpMatch) {
    return `HTTP ${httpMatch[1]}`;
  }
  if (/^Timed out\b/i.test(summary)) {
    return "Timed out";
  }

  return probeType === "exec" ? "Failed" : "Unreachable";
}

function buildPublicIncidents(
  openStates: readonly PublicAlertStateRow[],
  eventRows: readonly PublicAlertEventRow[],
  noteRows: readonly IncidentNoteRow[],
  publicMonitors: ReadonlyMap<
    string,
    { key: string; name: string; probeType: MonitorKind }
  >,
  publicNodes: ReadonlyMap<string, { key: string; label: string }>,
): PublicIncidentSummary[] {
  function resolveTarget(
    targetType: "monitor" | "node",
    targetId: string,
    incidentKey: string,
  ): { targetKey: string; name: string; probeType?: MonitorKind } | null {
    if (targetType === "monitor") {
      const m = publicMonitors.get(targetId);

      return m
        ? { targetKey: m.key, name: m.name, probeType: m.probeType }
        : null;
    }
    if (incidentKey !== `node:${targetId}:offline`) {
      return null;
    }
    const n = publicNodes.get(targetId);

    return n ? { targetKey: n.key, name: n.label } : null;
  }

  const pendingFiring = new Map<
    string,
    { startedAt: number; reason: string }
  >();
  const resolved: (Omit<PublicIncidentSummary, "key"> & { _key: string })[] =
    [];

  for (const ev of [...eventRows].reverse()) {
    const target = resolveTarget(ev.target_type, ev.target_id, ev.incident_key);
    if (!target) {
      continue;
    }
    if (ev.kind === "firing") {
      const existing = pendingFiring.get(ev.incident_key);
      pendingFiring.set(ev.incident_key, {
        startedAt: existing?.startedAt ?? ev.created_at,
        reason: sanitizePublicReason(
          ev.target_type,
          ev.summary,
          target.probeType,
        ),
      });
    } else {
      const started = pendingFiring.get(ev.incident_key);
      pendingFiring.delete(ev.incident_key);
      resolved.push({
        _key: ev.incident_key,
        target_key: target.targetKey,
        target_type: ev.target_type,
        name: target.name,
        state: "resolved",
        started_at: started?.startedAt ?? ev.created_at,
        resolved_at: ev.created_at,
        reason:
          started?.reason ??
          sanitizePublicReason(ev.target_type, ev.summary, target.probeType),
      });
    }
  }

  const ongoing: (Omit<PublicIncidentSummary, "key"> & { _key: string })[] = [];
  for (const st of openStates) {
    const target = resolveTarget(st.target_type, st.target_id, st.incident_key);
    if (!target) {
      continue;
    }
    const fired = pendingFiring.get(st.incident_key);
    ongoing.push({
      _key: st.incident_key,
      target_key: target.targetKey,
      target_type: st.target_type,
      name: target.name,
      state: "open",
      started_at: st.opened_at ?? fired?.startedAt ?? st.last_changed_at,
      resolved_at: null,
      reason: sanitizePublicReason(
        st.target_type,
        st.last_summary,
        target.probeType,
      ),
    });
  }

  const notesByKey = new Map<string, IncidentNoteRow[]>();
  for (const n of noteRows) {
    if (n.is_public !== 1) {
      continue;
    }
    const list = notesByKey.get(n.incident_key);
    if (list) {
      list.push(n);
    } else {
      notesByKey.set(n.incident_key, [n]);
    }
  }

  const allRuns: (Omit<PublicIncidentSummary, "key"> & { _key: string })[] = [
    ...ongoing,
    ...resolved,
  ];
  const runsByIncidentKey = new Map<string, typeof allRuns>();
  for (const run of allRuns) {
    const list = runsByIncidentKey.get(run._key);
    if (list) {
      list.push(run);
    } else {
      runsByIncidentKey.set(run._key, [run]);
    }
  }
  for (const [incKey, runs] of runsByIncidentKey) {
    const notes = notesByKey.get(incKey);
    if (!notes || notes.length === 0) {
      continue;
    }
    runs.sort((a, b) => a.started_at - b.started_at);
    for (let i = 0; i < runs.length; i += 1) {
      const run = runs[i];
      const nextStart = runs[i + 1]?.started_at ?? Infinity;
      const matched = notes
        .filter(
          (n) => n.created_at >= run.started_at && n.created_at < nextStart,
        )
        .sort((a, b) => a.created_at - b.created_at)
        .map((n) => ({
          id: n.id,
          status: n.status ?? null,
          message: n.message,
          created_at: n.created_at,
        }));
      if (matched.length > 0) {
        run.notes = matched;
      }
    }
  }

  ongoing.sort((a, b) => b.started_at - a.started_at);
  resolved.sort((a, b) => b.started_at - a.started_at);

  return [...ongoing, ...resolved]
    .slice(0, 20)
    .map(({ _key: _, ...item }, idx) => ({
      key: `i${idx}`,
      ...item,
    }));
}

function parseNodeCore(row: NodeCoreRow, now: number) {
  const system = row.system_json
    ? (JSON.parse(row.system_json) as SystemSnapshot)
    : null;
  const mounts = JSON.parse(row.mounts_json) as MountSnapshot[];
  const checks = JSON.parse(row.checks_json) as CheckSnapshot[];
  const series = JSON.parse(row.series_json) as SeriesSnapshot[];

  let overallStatus: NodeSummary["overall_status"];
  if (row.last_seen_at === null) {
    overallStatus = "pending";
  } else if (now > row.last_seen_at + row.interval_secs + row.grace_secs) {
    overallStatus = "offline";
  } else {
    overallStatus = worstHealthStatus([
      ...mounts.map((m) => m.status),
      ...checks.map((c) => c.status),
      ...series.flatMap((s) => (s.status ? [s.status] : [])),
    ]);
  }

  return { system, mounts, checks, series, overallStatus };
}

function downsampleSeries(
  pts: SeriesPoint[],
  maxPoints = MAX_DETAIL_POINTS,
): SeriesPoint[] {
  if (pts.length <= maxPoints) {
    return pts;
  }
  const last = pts.at(-1)!;
  const step = Math.max(
    60,
    Math.ceil(Math.max(1, last.ts - pts[0].ts) / maxPoints / 60) * 60,
  );
  const buckets: SeriesPoint[] = [];
  let bucketTs = Math.floor(pts[0].ts / step) * step;
  let sum = 0;
  let count = 0;
  let maxAux: number | null = null;

  for (const pt of pts) {
    const nextBucket = Math.floor(pt.ts / step) * step;
    if (nextBucket !== bucketTs) {
      buckets.push({
        ts: bucketTs,
        value: round1(sum / count),
        aux: maxAux,
      });
      bucketTs = nextBucket;
      sum = 0;
      count = 0;
      maxAux = null;
    }
    sum += pt.value;
    count += 1;
    if (
      pt.aux !== undefined &&
      pt.aux !== null &&
      (maxAux === null || pt.aux > maxAux)
    ) {
      maxAux = pt.aux;
    }
  }
  buckets.push({ ts: last.ts, value: last.value, aux: maxAux });

  return buckets;
}

function buildHistoryFromEntries(
  entries: readonly RecentSampleEntry[],
  allowed: ReadonlySet<string>,
  minTs: number,
  maxPoints = MAX_DETAIL_POINTS,
): Record<string, SeriesPoint[]> {
  if (allowed.size === 0) {
    return {};
  }
  const byTs = new Map<number, RecentSampleEntry[1]>();
  for (const [ts, values] of entries) {
    if (ts >= minTs) {
      byTs.set(ts, values);
    }
  }
  const hist: Record<string, SeriesPoint[]> = {};
  for (const [ts, values] of [...byTs.entries()].sort((a, b) => a[0] - b[0])) {
    for (const [key, entry] of Object.entries(values)) {
      if (allowed.has(key)) {
        (hist[key] ??= []).push(
          Array.isArray(entry)
            ? { ts, value: entry[0], aux: entry[1] }
            : { ts, value: entry, aux: null },
        );
      }
    }
  }
  for (const [key, pts] of Object.entries(hist)) {
    hist[key] = downsampleSeries(pts, maxPoints);
  }

  return hist;
}

function resolveMonitorRuntime(
  row: Pick<MonitorRow, "id" | "probe_from" | "managed_by_node_id">,
  hubStates: MonitorStateMap,
  nodeStatesById: ReadonlyMap<string, MonitorStateMap>,
): CompactMonitorRuntime | undefined {
  if (row.probe_from === "hub") {
    return hubStates[row.id];
  }

  return row.managed_by_node_id
    ? nodeStatesById.get(row.managed_by_node_id)?.[row.id]
    : undefined;
}

const buildAllowedSeriesKeys = (
  series: readonly SeriesSnapshot[],
): Set<string> =>
  new Set<string>([...BUILTIN_SERIES_KEYS, ...series.map((item) => item.key)]);

const monitorStatus = (raw: string | null): MonitorSummary["last_status"] =>
  raw === "ok" || raw === "fail" ? raw : "pending";

const buildAuthSummary = (config: LoadedConfig, passkeyCount: number) => ({
  password_enabled: hasPasswordLogin(config),
  cf_access_enabled: config.cfAccess !== null,
  passkey_count: passkeyCount,
  turnstile_site_key: config.turnstile?.siteKey ?? null,
});

function publicStoragePct(
  mounts: readonly MountSnapshot[],
  primaryMount: string | null,
): number | null {
  const disk = summarizeDisk(mounts, primaryMount);
  if (!disk) {
    return null;
  }
  if (disk.total_bytes === 0 && disk.status === "fail") {
    return 100;
  }

  return disk.pct === null ? null : round1(disk.pct);
}

export async function getDashboardSnapshot(
  db: SqlDatabase,
  config: LoadedConfig,
): Promise<DashboardSnapshot> {
  const now = unixNow();
  const [
    settingRows,
    passkeyRows,
    nodeRows,
    monitorRows,
    hubStateRows,
    jobRows,
    incidents,
    incidentReportRows,
    incidentNoteRows,
    eventRows,
    maintenanceRows,
  ] = (await db.allBatch([
    { sql: SELECT_SETTINGS_SQL },
    {
      sql: "SELECT id, name, device_type, backed_up, created_at, last_used_at FROM admin_passkeys ORDER BY created_at DESC",
    },
    {
      sql: `SELECT id, label, group_name, is_public, public_managed, primary_mount, interval_secs, grace_secs, grace_managed, muted_until, created_at,
                   last_seen_at, prev_net_at, rx_bps, tx_bps, month_rx_bytes, month_tx_bytes, traffic_reset_day, traffic_period_start,
                   system_json, mounts_json, checks_json, series_json, info_json, spark_json, monitor_states_json, agent_version
            FROM nodes ORDER BY sort_order ASC, id ASC`,
    },
    { sql: "SELECT * FROM monitors ORDER BY sort_order ASC, name ASC" },
    { sql: HUB_MONITOR_STATES_SQL },
    { sql: "SELECT * FROM jobs ORDER BY key ASC" },
    {
      sql: `SELECT incident_key, target_type, target_id, label, state, consecutive_failures, opened_at, acknowledged_at, last_changed_at, last_summary
            FROM alert_states ORDER BY state DESC, last_changed_at DESC`,
    },
    {
      sql: `SELECT id, title, status, impact, is_public, targets_json, updates_json, created_at, updated_at, resolved_at
            FROM incident_reports ORDER BY (resolved_at IS NOT NULL) ASC, updated_at DESC LIMIT 50`,
    },
    {
      sql: `SELECT id, incident_key, status, message, is_public, created_at
            FROM incident_notes ORDER BY created_at DESC LIMIT 100`,
    },
    {
      sql: `SELECT id, incident_key, target_type, target_id, label, kind, summary, created_at, delivery_json
            FROM alert_events ORDER BY created_at DESC LIMIT 100`,
    },
    {
      sql: "SELECT id, title, body, starts_at, ends_at, targets_json, created_at FROM maintenances ORDER BY starts_at DESC",
    },
  ])) as [
    SettingRow[],
    (Omit<PasskeySummary, "backed_up"> & { backed_up: number })[],
    SnapshotNodeRow[],
    MonitorRow[],
    { states_json: string }[],
    JobRow[],
    IncidentSummary[],
    IncidentReportRow[],
    IncidentNoteRow[],
    (Omit<AlertEventSummary, "delivery"> & { delivery_json: string })[],
    MaintenanceRow[],
  ];

  const settings = parseRuntimeSettings(settingRows, config);
  const passkeys: PasskeySummary[] = passkeyRows.map(
    ({ backed_up, ...rest }) => ({
      ...rest,
      backed_up: backed_up === 1,
    }),
  );

  const nodes: NodeSummary[] = nodeRows.map((row) => {
    const { system, mounts, checks, series, overallStatus } = parseNodeCore(
      row,
      now,
    );
    const hasTraffic = row.prev_net_at !== null;
    const sameTrafficPeriod =
      hasTraffic &&
      row.traffic_period_start ===
        trafficPeriodStart(now, row.traffic_reset_day);

    return {
      id: row.id,
      label: row.label,
      group: row.group_name ?? null,
      overall_status: overallStatus,
      is_public: row.is_public === 1,
      public_managed: row.public_managed === 1,
      primary_mount: row.primary_mount,
      interval_secs: row.interval_secs,
      grace_secs: row.grace_secs,
      grace_managed: row.grace_managed === 1,
      muted_until: row.muted_until,
      created_at: row.created_at,
      last_seen_at: row.last_seen_at,
      rx_bps: row.rx_bps,
      tx_bps: row.tx_bps,
      month_rx_bytes: hasTraffic
        ? sameTrafficPeriod
          ? row.month_rx_bytes
          : 0
        : null,
      month_tx_bytes: hasTraffic
        ? sameTrafficPeriod
          ? row.month_tx_bytes
          : 0
        : null,
      traffic_reset_day: row.traffic_reset_day,
      agent_version: row.agent_version,
      system,
      mounts,
      checks,
      series,
      info: JSON.parse(row.info_json) as InfoSnapshot[],
      history: parseNodeSpark(
        row.spark_json,
        buildAllowedSeriesKeys(series),
        now,
      ),
    };
  });

  const hubMonitorStates = parseMonitorStateMap(hubStateRows[0]?.states_json);
  const nodeMonitorStatesById = new Map<string, MonitorStateMap>(
    nodeRows.map((row) => [
      row.id,
      parseMonitorStateMap(row.monitor_states_json),
    ]),
  );

  const monitors: MonitorSummary[] = monitorRows.map((row) => {
    const runtime = resolveMonitorRuntime(
      row,
      hubMonitorStates,
      nodeMonitorStatesById,
    );

    return {
      id: row.id,
      name: row.name,
      group: row.group_name ?? null,
      probe: parseMonitorProbe(row.probe_json),
      public_url: row.public_url,
      interval_secs: row.interval_secs,
      failure_threshold: row.failure_threshold ?? null,
      enabled: row.enabled === 1,
      is_public: row.is_public === 1,
      public_managed: row.public_managed === 1,
      managed_by_node_id: row.managed_by_node_id,
      muted_until: row.muted_until,
      last_checked_at: runtime?.c ?? null,
      last_status: monitorStatus(runtime?.s ?? null),
      last_http_status: runtime?.h ?? null,
      last_latency_ms: runtime?.l ?? null,
      last_error: runtime?.e ?? null,
      samples: parseMonitorRuntimeSamples(runtime),
      rollups: parseMonitorRuntimeRollups(runtime),
    };
  });

  const jobs: JobSummary[] = jobRows.map(
    ({ ping_token_hash: _hash, ...row }) => ({
      ...row,
      overall_status: jobOverallStatus(row, now),
      next_due_at: jobNextDueAt(row),
    }),
  );

  return {
    now,
    version: manifest.version,
    public_base_url: config.publicBaseUrl,
    settings: {
      auto_register: settings.autoRegister,
      enrollment_token: settings.enrollmentToken,
      global_muted_until: settings.globalMutedUntil,
      site_title: settings.siteTitle,
      site_links: settings.siteLinks,
      failure_threshold: settings.failureThreshold,
      retention_days: settings.retentionDays,
      channels: buildChannelsFlags(settings.notifications),
      notifications: settings.notificationSummary,
      auth: buildAuthSummary(config, passkeys.length),
    },
    incidents,
    incident_reports: incidentReportRows.map(toIncidentReportSummary),
    incident_notes: incidentNoteRows.map(toIncidentNoteSummary),
    maintenances: maintenanceRows.map((row) => toMaintenanceSummary(row, now)),
    nodes,
    monitors,
    jobs,
    events: eventRows.map(({ delivery_json, ...rest }) => ({
      ...rest,
      delivery: JSON.parse(delivery_json) as Record<string, string>,
    })),
    passkeys,
  };
}

export async function getNodeHistory(
  db: SqlDatabase,
  nodeId: string,
  windowSecs: number,
): Promise<NodeHistoryResponse | null> {
  const now = unixNow();
  const minTs = now - windowSecs;
  let nodeRow: {
    id: string;
    series_json: string;
    recent_samples_json: string;
  } | null;
  let hourlyRows: RawNodeSample[] = [];

  if (windowSecs <= 3600) {
    nodeRow = await db.first<{
      id: string;
      series_json: string;
      recent_samples_json: string;
    }>("SELECT id, series_json, recent_samples_json FROM nodes WHERE id = ?1", [
      nodeId,
    ]);
  } else {
    const minHourTs = Math.floor(minTs / 3600) * 3600;
    const [nodeRows, sampleRows] = (await db.allBatch([
      {
        sql: "SELECT id, series_json, recent_samples_json FROM nodes WHERE id = ?1",
        params: [nodeId],
      },
      {
        sql: "SELECT ts, values_json FROM node_samples WHERE node_id = ?1 AND ts >= ?2 ORDER BY ts ASC",
        params: [nodeId, minHourTs],
      },
    ])) as [
      { id: string; series_json: string; recent_samples_json: string }[],
      RawNodeSample[],
    ];
    nodeRow = nodeRows[0] ?? null;
    hourlyRows = sampleRows;
  }

  if (!nodeRow) {
    return null;
  }
  const allowed = buildAllowedSeriesKeys(
    JSON.parse(nodeRow.series_json) as SeriesSnapshot[],
  );
  const entries: RecentSampleEntry[] = [];
  const flushedHours = new Set<number>();
  for (const row of hourlyRows) {
    flushedHours.add(row.ts);
    entries.push(...(JSON.parse(row.values_json) as RecentSampleEntry[]));
  }
  for (const entry of parseRecentSamples(nodeRow.recent_samples_json)) {
    if (!flushedHours.has(Math.floor(entry[0] / 3600) * 3600)) {
      entries.push(entry);
    }
  }

  const history = buildHistoryFromEntries(
    entries,
    allowed,
    minTs,
    MAX_DETAIL_POINTS,
  );

  return { node_id: nodeId, window_secs: windowSecs, history };
}

export async function getPublicStatusSnapshot(
  db: SqlDatabase,
  config: LoadedConfig,
): Promise<PublicStatusSnapshot> {
  const now = unixNow();
  const [
    settingRows,
    passkeyCountRows,
    monitorRows,
    hubStateRows,
    agentMonitorStateRows,
    nodeRows,
    openAlertStates,
    recentAlertEvents,
    incidentReportRows,
    incidentNoteRows,
    maintenanceRows,
  ] = (await db.allBatch([
    { sql: SELECT_SETTINGS_SQL },
    { sql: "SELECT COUNT(*) AS count FROM admin_passkeys" },
    {
      sql: `SELECT id, name, group_name, probe_from, probe_json, managed_by_node_id, public_url, enabled
            FROM monitors WHERE is_public = 1 ORDER BY sort_order ASC, name ASC`,
    },
    { sql: HUB_MONITOR_STATES_SQL },
    {
      sql: `SELECT id, monitor_states_json FROM nodes
            WHERE id IN (
              SELECT DISTINCT managed_by_node_id FROM monitors
              WHERE is_public = 1 AND probe_from = 'agent' AND managed_by_node_id IS NOT NULL
            )`,
    },
    {
      sql: `SELECT id, label, group_name, primary_mount, interval_secs, grace_secs, last_seen_at, system_json, mounts_json, checks_json, series_json, spark_json
            FROM nodes WHERE is_public = 1 ORDER BY sort_order ASC, label ASC`,
    },
    {
      sql: `SELECT incident_key, target_type, target_id, opened_at, last_changed_at, last_summary
            FROM alert_states WHERE state = 'open' AND target_type IN ('monitor', 'node')`,
    },
    {
      sql: `SELECT incident_key, target_type, target_id, kind, summary, created_at
            FROM alert_events WHERE target_type IN ('monitor', 'node') ORDER BY created_at DESC LIMIT 60`,
    },
    {
      sql: `SELECT id, title, status, impact, is_public, targets_json, updates_json, created_at, updated_at, resolved_at
            FROM incident_reports WHERE is_public = 1 AND (resolved_at IS NULL OR resolved_at >= ?1)
            ORDER BY (resolved_at IS NOT NULL) ASC, updated_at DESC LIMIT 30`,
      params: [now - 14 * 86_400],
    },
    {
      sql: `SELECT id, incident_key, status, message, is_public, created_at
            FROM incident_notes WHERE is_public = 1 ORDER BY created_at DESC LIMIT 100`,
    },
    {
      sql: "SELECT id, title, body, starts_at, ends_at, targets_json, created_at FROM maintenances WHERE ends_at > ?1 ORDER BY starts_at ASC",
      params: [now],
    },
  ])) as [
    SettingRow[],
    { count: number }[],
    MonitorRow[],
    { states_json: string }[],
    { id: string; monitor_states_json: string }[],
    NodeCoreRow[],
    PublicAlertStateRow[],
    PublicAlertEventRow[],
    IncidentReportRow[],
    IncidentNoteRow[],
    MaintenanceRow[],
  ];

  const settings = parseRuntimeSettings(settingRows, config);
  const hubMonitorStates = parseMonitorStateMap(hubStateRows[0]?.states_json);
  const agentMonitorStatesByNode = new Map<string, MonitorStateMap>(
    agentMonitorStateRows.map((row) => [
      row.id,
      parseMonitorStateMap(row.monitor_states_json),
    ]),
  );

  const publicMonitorsById = new Map<
    string,
    { key: string; name: string; probeType: MonitorKind }
  >();
  const monitors = monitorRows.map((row, idx) => {
    const key = `m${idx}`;
    const runtime = resolveMonitorRuntime(
      row,
      hubMonitorStates,
      agentMonitorStatesByNode,
    );
    const status = monitorStatus(runtime?.s ?? null);
    const allSamples = parseMonitorRuntimeSamples(runtime);
    const probe = parseMonitorProbe(row.probe_json);
    publicMonitorsById.set(row.id, {
      key,
      name: row.name,
      probeType: probe.type,
    });

    return {
      key,
      name: row.name,
      group: row.group_name ?? null,
      has_latency: probe.type !== "exec",
      public_url: row.public_url,
      enabled: row.enabled === 1,
      last_checked_at: runtime?.c ?? null,
      last_status: status,
      last_latency_ms: runtime?.l ?? null,
      status_detail:
        status === "fail"
          ? runtime?.h
            ? `HTTP ${runtime.h}`
            : probe.type === "exec"
              ? "Failed"
              : "Unreachable"
          : null,
      samples: allSamples.slice(-36),
      rollups: parseMonitorRuntimeRollups(runtime),
    };
  });

  const nodePublicKeys = await Promise.all(
    nodeRows.map((row) => publicNodeKey(row.id)),
  );
  const publicNodesById = new Map<string, { key: string; label: string }>();
  const nodes = nodeRows.map((row, idx) => {
    const key = nodePublicKeys[idx];
    publicNodesById.set(row.id, { key, label: row.label });
    const { system, mounts, overallStatus } = parseNodeCore(row, now);
    const hist = parseNodeSpark(row.spark_json, PUBLIC_SPARK_KEYS, now);
    const rawMemPct = memPercent(system);
    const memPct = rawMemPct === null ? null : round1(rawMemPct);

    return {
      key,
      label: row.label,
      group: row.group_name ?? null,
      overall_status: overallStatus,
      uptime_secs:
        overallStatus === "offline" ? null : (system?.uptime_secs ?? null),
      cpu_pct: system?.cpu_pct ?? null,
      mem_pct: memPct,
      storage_pct: publicStoragePct(mounts, row.primary_mount),
      cpu_history: hist._cpu ?? [],
      mem_history: hist._mem ?? [],
    };
  });

  return {
    now,
    version: manifest.version,
    public_base_url: config.publicBaseUrl,
    site_title: settings.siteTitle,
    site_links: settings.siteLinks,
    auth: buildAuthSummary(config, passkeyCountRows[0]?.count ?? 0),
    monitors,
    nodes,
    incidents: buildPublicIncidents(
      openAlertStates,
      recentAlertEvents,
      incidentNoteRows,
      publicMonitorsById,
      publicNodesById,
    ),
    incident_reports: buildPublicIncidentReports(
      incidentReportRows,
      now,
      publicMonitorsById,
      publicNodesById,
    ),
    maintenances: buildPublicMaintenances(
      maintenanceRows,
      now,
      publicMonitorsById,
      publicNodesById,
    ),
  };
}
