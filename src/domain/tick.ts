import type { LoadedConfig } from "../config.ts";
import type { SqlDatabase, SqlStatement } from "../db/index.ts";
import { formatAge, unixNow } from "../shared/index.ts";
import type { AlertObservation, AlertStateRow } from "./alerts.ts";
import { buildAlertStatements } from "./alerts.ts";
import type { JobRow } from "./jobs.ts";
import { jobNextDueAt, jobOverdueSummary } from "./jobs.ts";
import type { MaintenanceRow } from "./maintenances.ts";
import {
  maintenanceMuteUntil,
  parseActiveMaintenances,
} from "./maintenances.ts";
import type { MonitorStateMap, ProbeResult } from "./monitors.ts";
import {
  applyMonitorProbeResult,
  buildHubMonitorStatesUpsertStatement,
  monitorOkSummary,
  parseMonitorProbe,
  parseMonitorRuntimeSamples,
  parseMonitorStateMap,
  probeMonitor,
} from "./monitors.ts";
import type { SettingRow } from "./settings.ts";
import {
  loadNotificationConfig,
  parseRuntimeSettings,
  upsertSettingStmt,
} from "./settings.ts";

interface TickCandidateRow {
  id: string;
  probe_json: string;
  interval_secs: number;
}

interface TickMonitorRow {
  id: string;
  name: string;
  probe_from: "hub" | "agent";
  probe_json: string;
  managed_by_node_id: string | null;
  interval_secs: number;
  failure_threshold: number | null;
  enabled: number;
  muted_until: number;
}

interface TickNodeRow {
  id: string;
  label: string;
  interval_secs: number;
  grace_secs: number;
  muted_until: number;
  last_seen_at: number;
  monitor_states_json: string;
}

interface PreProbeContextRow {
  candidates_json: string;
  hub_states_json: string | null;
}

interface PostProbeContextRow {
  settings_json: string;
  hub_states_json: string | null;
  monitors_json: string;
  nodes_json: string;
  jobs_json: string;
  alerts_json: string;
  maint_json: string;
}

export interface TickOptions {
  forceMonitors?: boolean;
}

export interface TickReport {
  probed_monitors: number;
  evaluated_nodes: number;
  evaluated_jobs: number;
  pruned: boolean;
}

const MAX_SERIES_RETENTION_DAYS = 7;
const MAX_PROBES_PER_TICK = 25;

const PRE_PROBE_SQL = `SELECT
  (SELECT json_group_array(json_object(
    'id', id, 'probe_json', probe_json, 'interval_secs', interval_secs
  )) FROM monitors WHERE enabled = 1 AND probe_from = 'hub') AS candidates_json,
  (SELECT states_json FROM monitor_states WHERE scope = 'hub') AS hub_states_json`;

const POST_PROBE_SQL = `SELECT
  (SELECT json_group_array(json_object('key', key, 'value', value))
   FROM system_settings
   WHERE key IN ('failure_threshold', 'global_muted_until', 'retention_days', 'last_prune_at')) AS settings_json,
  (SELECT states_json FROM monitor_states WHERE scope = 'hub') AS hub_states_json,
  (SELECT json_group_array(json_object(
    'id', id, 'name', name, 'probe_from', probe_from, 'probe_json', probe_json,
    'managed_by_node_id', managed_by_node_id, 'interval_secs', interval_secs,
    'failure_threshold', failure_threshold, 'enabled', enabled, 'muted_until', muted_until
  )) FROM monitors WHERE enabled = 1) AS monitors_json,
  (SELECT json_group_array(json_object(
    'id', id, 'label', label, 'interval_secs', interval_secs,
    'grace_secs', grace_secs, 'muted_until', muted_until,
    'last_seen_at', last_seen_at, 'monitor_states_json', monitor_states_json
  )) FROM nodes WHERE last_seen_at IS NOT NULL) AS nodes_json,
  (SELECT json_group_array(json_object(
    'key', key, 'label', label, 'managed_by_node_id', managed_by_node_id,
    'interval_secs', interval_secs, 'grace_secs', grace_secs,
    'muted_until', muted_until, 'created_at', created_at,
    'last_run_at', last_run_at, 'next_run_at', next_run_at,
    'last_status', last_status
  )) FROM jobs
   WHERE managed_by_node_id IS NULL
     AND interval_secs IS NOT NULL
     AND last_status NOT IN ('fail', 'overdue')) AS jobs_json,
  (SELECT json_group_array(json_object(
    'incident_key', incident_key, 'target_type', target_type,
    'target_id', target_id, 'label', label, 'state', state,
    'consecutive_failures', consecutive_failures, 'opened_at', opened_at,
    'acknowledged_at', acknowledged_at, 'notified_open', notified_open,
    'last_changed_at', last_changed_at, 'last_summary', last_summary
  )) FROM alert_states) AS alerts_json,
  (SELECT json_group_array(json_object(
    'id', id, 'title', title, 'body', body,
    'starts_at', starts_at, 'ends_at', ends_at,
    'targets_json', targets_json, 'created_at', created_at
  )) FROM maintenances WHERE starts_at <= ?1 AND ends_at > ?1) AS maint_json`;

export async function runTick(
  db: SqlDatabase,
  config: LoadedConfig,
  options: TickOptions = {},
): Promise<TickReport> {
  const probeStart = unixNow();
  const preRow = await db.first<PreProbeContextRow>(PRE_PROBE_SQL);
  const candidates = preRow?.candidates_json
    ? (JSON.parse(preRow.candidates_json) as TickCandidateRow[])
    : [];
  const preHubStates = parseMonitorStateMap(preRow?.hub_states_json);

  const dueMonitors = options.forceMonitors
    ? candidates
    : candidates
        .filter((m) => {
          const lastCheckedAt = preHubStates[m.id]?.c ?? null;

          return (
            lastCheckedAt === null ||
            probeStart - lastCheckedAt >= Math.max(10, m.interval_secs - 5)
          );
        })
        .sort(
          (a, b) => (preHubStates[a.id]?.c ?? 0) - (preHubStates[b.id]?.c ?? 0),
        )
        .slice(0, MAX_PROBES_PER_TICK);

  // Execute external HTTP probes before reading mutable state so slow I/O cannot cause stale overwrites.
  const probeResults = new Map<string, ProbeResult>();
  for (let i = 0; i < dueMonitors.length; i += 6) {
    const slice = dueMonitors.slice(i, i + 6);
    const results = await Promise.all(
      slice.map((m) =>
        probeMonitor(
          parseMonitorProbe(m.probe_json) as Extract<
            ReturnType<typeof parseMonitorProbe>,
            { from: "hub" }
          >,
        ),
      ),
    );
    for (const [idx, res] of results.entries()) {
      probeResults.set(slice[idx].id, res);
    }
  }

  const now = unixNow();
  const postRow = await db.first<PostProbeContextRow>(POST_PROBE_SQL, [now]);
  const settingRows = postRow?.settings_json
    ? (JSON.parse(postRow.settings_json) as SettingRow[])
    : [];
  const hubStates = parseMonitorStateMap(postRow?.hub_states_json);
  const allMonitors = postRow?.monitors_json
    ? (JSON.parse(postRow.monitors_json) as TickMonitorRow[])
    : [];
  const nodes = postRow?.nodes_json
    ? (JSON.parse(postRow.nodes_json) as TickNodeRow[])
    : [];
  const jobs = postRow?.jobs_json
    ? (JSON.parse(postRow.jobs_json) as JobRow[])
    : [];
  const existingAlertStates = postRow?.alerts_json
    ? (JSON.parse(postRow.alerts_json) as AlertStateRow[])
    : [];
  const activeMaintenanceRows = postRow?.maint_json
    ? (JSON.parse(postRow.maint_json) as MaintenanceRow[])
    : [];

  const settings = parseRuntimeSettings(settingRows, config);
  const activeMaintenances = parseActiveMaintenances(activeMaintenanceRows);
  const observations: AlertObservation[] = [];
  const writeStatements: SqlStatement[] = [];
  let appliedProbes = 0;

  const nodeMonitorStatesById = new Map<string, MonitorStateMap>();
  const offlineNodeIds = new Set<string>();
  for (const node of nodes) {
    nodeMonitorStatesById.set(
      node.id,
      parseMonitorStateMap(node.monitor_states_json),
    );
    if (now > node.last_seen_at + node.interval_secs + node.grace_secs) {
      offlineNodeIds.add(node.id);
    }
  }
  const dirtyAgentNodes = new Set<string>();

  for (const m of allMonitors) {
    const probe = parseMonitorProbe(m.probe_json);
    if (probe.from === "agent") {
      if (!m.managed_by_node_id) {
        continue;
      }
      const nodeStates = nodeMonitorStatesById.get(m.managed_by_node_id);
      const runtime = nodeStates?.[m.id];
      const lastCheckedAt = runtime?.c ?? null;
      if (
        nodeStates &&
        runtime &&
        lastCheckedAt !== null &&
        now > lastCheckedAt + m.interval_secs + probe.grace_secs
      ) {
        const staleSummary = `No report from ${m.managed_by_node_id} since ${formatAge(lastCheckedAt, now)}`;
        const lastSampleTs =
          parseMonitorRuntimeSamples(runtime).at(-1)?.ts ?? null;
        const needsSample =
          lastSampleTs === null ||
          now - lastSampleTs >= Math.max(30, m.interval_secs - 5);
        if (needsSample) {
          nodeStates[m.id] = applyMonitorProbeResult(
            runtime,
            {
              ok: false,
              httpStatus: null,
              latencyMs: null,
              error: staleSummary,
            },
            now,
            { updateCheckedAt: false },
          );
          dirtyAgentNodes.add(m.managed_by_node_id);
        } else if (runtime.s !== "fail" || runtime.e !== staleSummary) {
          nodeStates[m.id] = {
            ...runtime,
            s: "fail",
            h: null,
            l: null,
            e: staleSummary,
          };
          dirtyAgentNodes.add(m.managed_by_node_id);
        }
        if (!offlineNodeIds.has(m.managed_by_node_id)) {
          observations.push({
            incidentKey: `monitor:${m.id}`,
            targetType: "monitor",
            targetId: m.id,
            label: `Monitor: ${m.name}`,
            failing: true,
            summary: staleSummary,
            threshold: 1,
            targetMutedUntil: Math.max(
              m.muted_until,
              maintenanceMuteUntil(activeMaintenances, "monitor", m.id),
            ),
          });
        }
      }

      continue;
    }
    const res = probeResults.get(m.id);
    if (!res) {
      continue;
    }
    appliedProbes += 1;
    hubStates[m.id] = applyMonitorProbeResult(hubStates[m.id], res, now);
    observations.push({
      incidentKey: `monitor:${m.id}`,
      targetType: "monitor",
      targetId: m.id,
      label: `Monitor: ${m.name}`,
      failing: !res.ok,
      summary: res.ok
        ? monitorOkSummary(probe.type, res)
        : (res.error ?? "Request failed"),
      threshold: m.failure_threshold ?? settings.failureThreshold,
      targetMutedUntil: Math.max(
        m.muted_until,
        maintenanceMuteUntil(activeMaintenances, "monitor", m.id),
      ),
    });
  }

  if (appliedProbes > 0) {
    writeStatements.push(buildHubMonitorStatesUpsertStatement(hubStates));
  }
  for (const nodeId of dirtyAgentNodes) {
    writeStatements.push({
      sql: "UPDATE nodes SET monitor_states_json = ?1 WHERE id = ?2",
      params: [JSON.stringify(nodeMonitorStatesById.get(nodeId) ?? {}), nodeId],
    });
  }

  for (const node of nodes) {
    if (offlineNodeIds.has(node.id)) {
      observations.push({
        incidentKey: `node:${node.id}:offline`,
        targetType: "node",
        targetId: node.id,
        label: `${node.label}: Connectivity`,
        failing: true,
        summary: `No report since ${formatAge(node.last_seen_at, now)} (expected every ${node.interval_secs}s)`,
        threshold: 1,
        targetMutedUntil: Math.max(
          node.muted_until,
          maintenanceMuteUntil(activeMaintenances, "node", node.id),
        ),
      });
    }
  }

  for (const job of jobs) {
    const dueAt = jobNextDueAt(job);
    if (dueAt !== null && now > dueAt + job.grace_secs) {
      observations.push({
        incidentKey: `job:${job.key}`,
        targetType: "job",
        targetId: job.key,
        label: `Job: ${job.label}`,
        failing: true,
        summary: jobOverdueSummary(job, now),
        threshold: 1,
        targetMutedUntil: job.muted_until,
      });
    }
  }

  writeStatements.push(
    ...(await buildAlertStatements(
      config.publicBaseUrl,
      () => loadNotificationConfig(db, config),
      observations,
      existingAlertStates,
      settings.globalMutedUntil,
      now,
    )),
  );

  let pruned = false;
  if (now - settings.lastPruneAt >= 3600) {
    const seriesCutoff =
      Math.floor(
        (now -
          Math.min(settings.retentionDays, MAX_SERIES_RETENTION_DAYS) *
            86_400) /
          3600,
      ) * 3600;
    for (const node of nodes) {
      writeStatements.push({
        sql: "DELETE FROM node_samples WHERE node_id = ?1 AND ts < ?2",
        params: [node.id, seriesCutoff],
      });
    }
    writeStatements.push(
      {
        sql: "DELETE FROM alert_events WHERE created_at < ?1",
        params: [now - settings.retentionDays * 86_400],
      },
      {
        sql: "DELETE FROM maintenances WHERE ends_at < ?1",
        params: [now - settings.retentionDays * 86_400],
      },
      {
        sql: "DELETE FROM admin_sessions WHERE expires_at <= ?1",
        params: [now],
      },
      {
        sql: "DELETE FROM webauthn_challenges WHERE expires_at <= ?1",
        params: [now],
      },
      upsertSettingStmt("last_prune_at", String(now), now),
    );
    pruned = true;
  }

  await db.batch(writeStatements);

  return {
    probed_monitors: appliedProbes,
    evaluated_nodes: nodes.length,
    evaluated_jobs: jobs.length,
    pruned,
  };
}
