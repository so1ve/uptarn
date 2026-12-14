import fs from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/config.ts";
import type { SqlDatabase, SqlStatement } from "../src/db/index.ts";
import type { NodeDatabase } from "../src/db/node.ts";
import { applyMigrations, openNodeSqlite } from "../src/db/node.ts";
import {
  createNode,
  getDashboardSnapshot,
  getNodeHistory,
  ingestNodeReport,
  runTick,
  upsertMonitor,
} from "../src/domain/index.ts";
import type { NodeReportPayload } from "../src/shared/index.ts";

function traceSql(inner: SqlDatabase) {
  const reads: string[] = [];
  const writes: string[] = [];
  const db: SqlDatabase = {
    all: (sql, params) => {
      reads.push(sql);

      return inner.all(sql, params);
    },
    first: (sql, params) => {
      reads.push(sql);

      return inner.first(sql, params);
    },
    run: (sql, params) => {
      writes.push(sql);

      return inner.run(sql, params);
    },
    allBatch: (stmts) => {
      for (const s of stmts) {
        reads.push(s.sql);
      }

      return inner.allBatch(stmts);
    },
    batch: (stmts: readonly SqlStatement[]) => {
      for (const s of stmts) {
        writes.push(s.sql);
      }

      return inner.batch(stmts);
    },
  };

  return { db, reads, writes };
}

describe("D1 write-volume optimizations", () => {
  let inner: NodeDatabase;

  beforeEach(async () => {
    inner = openNodeSqlite(":memory:");
    await applyMigrations(inner);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    inner.close();
  });

  it("skips unchanged managed jobs, open alert_states, unchanged node index columns, and keeps steady-state ingest to 1 read + 1 write", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_040 * 1000);
    const config = loadConfig({
      PUBLIC_BASE_URL: "https://status.example.com",
      FAILURE_THRESHOLD: "1",
    });
    const { token } = await createNode(inner, {
      id: "homelab",
      label: "Homelab",
      group: null,
      interval_secs: 60,
      grace_secs: 120,
      is_public: false,
    });

    const baseReport: NodeReportPayload = {
      node_id: "homelab",
      label: "Homelab",
      interval_secs: 60,
      grace_secs: 120,
      system: { uptime_secs: 1000, cpu_pct: 5, load_1m: 0.2 },
      checks: [
        {
          key: "systemd",
          label: "systemd",
          status: "fail",
          summary: "1 failed unit",
        },
      ],
      monitors: [
        {
          key: "pg",
          name: "PostgreSQL",
          from: "agent",
          type: "tcp",
          target: "127.0.0.1:5432",
          result: { ok: true, latency_ms: 1.5 },
        },
        {
          key: "caddy",
          name: "Caddy",
          from: "agent",
          type: "exec",
          result: { ok: true, latency_ms: 4 },
        },
      ],
      jobs: [
        {
          key: "restic",
          label: "Restic backup",
          schedule: "daily",
          status: "ok",
          last_run_at: 1_700_000_000,
          next_run_at: 1_700_086_400,
          duration_ms: 4200,
          summary: "snapshot ok",
          detail: null,
        },
      ],
    };

    const { db, reads, writes } = traceSql(inner);

    // First report creates the managed monitors, managed job, and opens the failing check alert.
    await ingestNodeReport(db, config, baseReport, token);

    expect(writes.some((sql) => sql.includes("INSERT INTO jobs"))).toBeTruthy();
    expect(
      writes.some((sql) => sql.includes("INSERT INTO alert_states")),
    ).toBeTruthy();

    // Second identical report in the same hour should:
    // 1. Issue exactly 1 read query and 1 write query (UPDATE nodes)
    // 2. Skip writing to monitors, node_samples, jobs, and alert_states
    // 3. Not rewrite indexed label/is_public columns on nodes
    vi.setSystemTime(1_700_000_100 * 1000);
    reads.length = 0;
    writes.length = 0;
    await ingestNodeReport(db, config, baseReport, token);

    expect(reads).toHaveLength(1);
    expect(writes).toHaveLength(1);

    const nodeUpdate = writes[0];

    expect(nodeUpdate).toContain("UPDATE nodes SET");
    expect(nodeUpdate).not.toContain("label =");
    expect(nodeUpdate).not.toContain("is_public =");
    expect(writes.some((sql) => sql.includes("monitors"))).toBeFalsy();
    expect(writes.some((sql) => sql.includes("node_samples"))).toBeFalsy();
    expect(writes.some((sql) => sql.includes("jobs"))).toBeFalsy();
    expect(writes.some((sql) => sql.includes("alert_states"))).toBeFalsy();

    // Changing label, job summary, and alert summary triggers targeted UPDATEs without touching index keys.
    vi.setSystemTime(1_700_000_160 * 1000);
    writes.length = 0;
    await ingestNodeReport(
      db,
      config,
      {
        ...baseReport,
        label: "Homelab v2",
        checks: [
          {
            key: "systemd",
            label: "systemd",
            status: "fail",
            summary: "2 failed units",
          },
        ],
        jobs: [
          {
            ...baseReport.jobs![0],
            status: "fail",
            summary: "backup failed",
            detail: "disk full",
          },
        ],
      },
      token,
    );

    const renamedNodeUpdate = writes.find((sql) =>
      sql.startsWith("UPDATE nodes SET"),
    );

    expect(renamedNodeUpdate).toContain("label =");
    expect(renamedNodeUpdate).not.toContain("is_public =");

    const jobUpdate = writes.find((sql) => sql.startsWith("UPDATE jobs"));

    expect(jobUpdate).toBeDefined();
    expect(jobUpdate).not.toContain("node_id =");
    expect(jobUpdate).not.toContain("managed_by_node_id =");

    const alertUpdate = writes.find((sql) =>
      sql.startsWith("UPDATE alert_states SET"),
    );

    expect(alertUpdate).toBeDefined();
    expect(alertUpdate).not.toContain("state =");

    const updatedJob = await inner.first<{
      last_status: string;
      last_summary: string;
    }>(
      "SELECT last_status, last_summary FROM jobs WHERE key = 'homelab:restic'",
    );

    expect(updatedJob).toEqual({
      last_status: "fail",
      last_summary: "backup failed",
    });

    const updatedNode = await inner.first<{ label: string }>(
      "SELECT label FROM nodes WHERE id = 'homelab'",
    );

    expect(updatedNode).toEqual({ label: "Homelab v2" });
  });

  it("batches all hub monitor probe writes into 1 monitor_states upsert per tick", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000 * 1000);
    const config = loadConfig({
      PUBLIC_BASE_URL: "https://status.example.com",
    });
    for (let i = 0; i < 5; i += 1) {
      await upsertMonitor(inner, {
        id: `mon-${i}`,
        name: `Monitor ${i}`,
        url: `https://example-${i}.test/health`,
        interval_secs: 60,
      });
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok", { status: 200 })),
    );

    // Prime last_prune_at so the measured tick only executes steady-state monitor probing.
    await runTick(inner, config);

    vi.setSystemTime(1_700_000_060 * 1000);
    const { db, reads, writes } = traceSql(inner);
    const report = await runTick(db, config);

    expect(report.probed_monitors).toBe(5);
    expect(reads).toHaveLength(2);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("INSERT INTO monitor_states");

    const snap = await getDashboardSnapshot(inner, config);

    expect(snap.monitors).toHaveLength(5);

    for (const m of snap.monitors) {
      expect(m.last_status).toBe("ok");
      expect(m.last_checked_at).toBe(1_700_000_060);
      expect(m.samples.length).toBeGreaterThanOrEqual(2);
    }
  });

  it("flushes node_samples once per hour and serves 1h history from nodes.recent_samples_json without reading node_samples", async () => {
    vi.useFakeTimers();
    const config = loadConfig({
      PUBLIC_BASE_URL: "https://status.example.com",
    });
    const { token } = await createNode(inner, {
      id: "edge",
      label: "Edge",
    });

    // Three reports within hour 3600 (3660, 3720, 3960): zero node_samples writes.
    for (const [ts, cpu] of [
      [3660, 10],
      [3720, 20],
      [3960, 30],
    ] as const) {
      vi.setSystemTime(ts * 1000);
      await ingestNodeReport(
        inner,
        config,
        {
          node_id: "edge",
          system: { uptime_secs: ts, cpu_pct: cpu },
        },
        token,
      );
    }

    await expect(
      inner.all("SELECT ts FROM node_samples WHERE node_id = 'edge'"),
    ).resolves.toHaveLength(0);

    // 1h history reads only nodes (no node_samples query) and retains full 1-minute resolution.
    const { db, reads } = traceSql(inner);
    const hist1h = await getNodeHistory(db, "edge", 3600);

    expect(reads).toHaveLength(1);
    expect(reads[0]).not.toContain("node_samples");
    expect(hist1h?.history._cpu).toEqual([
      { ts: 3660, value: 10, aux: null },
      { ts: 3720, value: 20, aux: null },
      { ts: 3960, value: 30, aux: null },
    ]);

    // First report in hour 7200 flushes hour 3600 as 1 compacted hourly row (5-minute buckets).
    vi.setSystemTime(7260 * 1000);
    await ingestNodeReport(
      inner,
      config,
      {
        node_id: "edge",
        system: { uptime_secs: 7260, cpu_pct: 40 },
      },
      token,
    );

    const rows = await inner.all<{ ts: number; values_json: string }>(
      "SELECT ts, values_json FROM node_samples WHERE node_id = 'edge'",
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].ts).toBe(3600);
    expect(JSON.parse(rows[0].values_json)).toEqual([
      [3600, { _cpu: 15 }],
      [3900, { _cpu: 30 }],
    ]);

    // Second report in hour 7200 does not re-flush hour 3600.
    vi.setSystemTime(7320 * 1000);
    const { db: db2, writes } = traceSql(inner);
    await ingestNodeReport(
      db2,
      config,
      {
        node_id: "edge",
        system: { uptime_secs: 7320, cpu_pct: 50 },
      },
      token,
    );

    expect(writes.some((sql) => sql.includes("node_samples"))).toBeFalsy();

    // 24h history merges flushed hourly node_samples with current-hour recent_samples_json.
    const hist24h = await getNodeHistory(inner, "edge", 86_400);

    expect(hist24h?.history._cpu).toEqual([
      { ts: 3600, value: 15, aux: null },
      { ts: 3900, value: 30, aux: null },
      { ts: 7260, value: 40, aux: null },
      { ts: 7320, value: 50, aux: null },
    ]);
  });

  it("migrates legacy monitor runtime columns and per-minute node_samples losslessly in 0017", async () => {
    const legacy = openNodeSqlite(":memory:");
    try {
      const migrationsDir = path.resolve(import.meta.dirname, "../migrations");
      const files = fs
        .readdirSync(migrationsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort();
      const splitSql = (sql: string) =>
        sql
          .split(/\r?\n/)
          .filter((l) => !l.trimStart().startsWith("--"))
          .join("\n")
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean);

      for (const file of files) {
        if (file === "0017_compact_runtime.sql") {
          break;
        }
        const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
        await legacy.batch(splitSql(sql).map((s) => ({ sql: s })));
      }

      await legacy.run(
        `INSERT INTO nodes (id, label, token_hash, created_at, last_seen_at)
         VALUES ('n1', 'Node 1', 'hash', 1000, 7320)`,
      );
      await legacy.run(
        `INSERT INTO monitors (id, name, probe_from, probe_json, created_at, last_checked_at, last_status, last_http_status, last_latency_ms, samples_json, rollup_json)
         VALUES ('blog', 'Blog', 'hub', '{"from":"hub","type":"http","url":"https://blog.test","method":"GET","expected_status_min":200,"expected_status_max":299,"expected_body":null,"timeout_ms":8000}',
                 1000, 7320, 'ok', 200, 42.5, '[[7320,1,42.5]]', '{"m30":[[7200,1,1,43,1]]}')`,
      );
      await legacy.run(
        `INSERT INTO monitors (id, name, probe_from, probe_json, managed_by_node_id, created_at, last_checked_at, last_status, last_latency_ms, samples_json, rollup_json)
         VALUES ('n1:pg', 'Postgres', 'agent', '{"from":"agent","type":"tcp","target":"127.0.0.1:5432","grace_secs":120}',
                 'n1', 1000, 7320, 'ok', 2.1, '[[7320,1,2.1]]', '{"m30":[[7200,1,1,2,1]]}')`,
      );
      for (const [ts, cpu] of [
        [3600, 11],
        [3660, 12],
        [3900, 22],
        [7260, 33],
        [7320, 44],
      ] as const) {
        await legacy.run(
          "INSERT INTO node_samples (node_id, ts, values_json) VALUES ('n1', ?1, ?2)",
          [ts, JSON.stringify({ _cpu: cpu })],
        );
      }

      for (const file of files.filter((f) => f >= "0017_compact_runtime.sql")) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
        await legacy.batch(splitSql(sql).map((s) => ({ sql: s })));
      }

      vi.useFakeTimers();
      vi.setSystemTime(7320 * 1000);
      const config = loadConfig({
        PUBLIC_BASE_URL: "https://status.example.com",
      });
      const snap = await getDashboardSnapshot(legacy, config);
      const blog = snap.monitors.find((m) => m.id === "blog")!;
      const pg = snap.monitors.find((m) => m.id === "n1:pg")!;

      expect(blog).toMatchObject({
        last_checked_at: 7320,
        last_status: "ok",
        last_http_status: 200,
        last_latency_ms: 42.5,
      });
      expect(blog.samples).toEqual([{ ts: 7320, ok: true, latency_ms: 42.5 }]);
      expect(blog.rollups.m30).toEqual([
        { ts: 7200, ok: 1, total: 1, avg_ms: 43 },
      ]);
      expect(pg).toMatchObject({
        last_checked_at: 7320,
        last_status: "ok",
        last_latency_ms: 2.1,
      });

      const hist1h = await getNodeHistory(legacy, "n1", 3600);
      const hist24h = await getNodeHistory(legacy, "n1", 86_400);

      expect(hist1h?.history._cpu).toEqual([
        { ts: 3900, value: 22, aux: null },
        { ts: 7260, value: 33, aux: null },
        { ts: 7320, value: 44, aux: null },
      ]);
      expect(hist24h?.history._cpu).toEqual([
        { ts: 3600, value: 11, aux: null },
        { ts: 3900, value: 22, aux: null },
        { ts: 7260, value: 33, aux: null },
        { ts: 7320, value: 44, aux: null },
      ]);
    } finally {
      legacy.close();
    }
  });
});
