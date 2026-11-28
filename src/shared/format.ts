import type {
  HealthStatus,
  MountSnapshot,
  SeriesUnit,
  SystemSnapshot,
  TargetType,
} from "./protocol.ts";

export const unixNow = (): number => Math.floor(Date.now() / 1000);

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const worstHealthStatus = (
  statuses: readonly HealthStatus[],
): HealthStatus =>
  statuses.includes("fail")
    ? "fail"
    : statuses.includes("warn")
      ? "warn"
      : "ok";

export const round1 = (n: number): number => Math.round(n * 10) / 10;

export const clampPct = (value: number): number =>
  Math.min(100, Math.max(0, value));

export const percent = (used: number, total: number): number | null =>
  total > 0 ? (used / total) * 100 : null;

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"]/g, (ch) => HTML_ESCAPES[ch]);

export const memPercent = (system: SystemSnapshot | null): number | null =>
  system?.mem_used_bytes !== undefined && system.mem_total_bytes !== undefined
    ? percent(system.mem_used_bytes, system.mem_total_bytes)
    : null;

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "0 B";
  }
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }

  return index === 0
    ? `${Math.round(value)} B`
    : `${value.toFixed(1)} ${units[index]}`;
}

export const formatBps = (bps: number): string =>
  !Number.isFinite(bps) || bps <= 0 ? "0 B/s" : `${formatBytes(bps)}/s`;

export function formatUsage(used: number, total: number): string {
  const u = formatBytes(used);
  const t = formatBytes(total);
  const [uVal, uUnit] = u.split(" ");

  return uUnit === t.split(" ")[1] ? `${uVal} / ${t}` : `${u} / ${t}`;
}

export function formatDuration(totalSecs: number): string {
  const secs = Math.max(0, Math.floor(totalSecs));
  if (secs < 60) {
    return `${secs}s`;
  }
  const days = Math.floor(secs / 86_400);
  const hours = Math.floor((secs % 86_400) / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }

  return `${mins}m`;
}

export function formatMs(ms: number): string {
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  const secs = ms / 1000;

  return secs < 60 ? `${secs.toFixed(1)} s` : formatDuration(secs);
}

export function formatAge(ts: number | null | undefined, now: number): string {
  if (ts === null || ts === undefined) {
    return "never";
  }
  const delta = Math.max(0, now - ts);

  return delta < 5 ? "just now" : `${formatDuration(delta)} ago`;
}

export const PERMANENT_MUTE_UNTIL = 253_402_300_799;

export const isPermanentMute = (untilTs: number): boolean =>
  untilTs >= PERMANENT_MUTE_UNTIL;

export const formatRemaining = (untilTs: number, now: number): string =>
  untilTs <= now ? "expired" : formatDuration(untilTs - now);

export const formatClock = (ts: number, showSeconds = false): string =>
  new Date(ts * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    ...(showSeconds ? { second: "2-digit" } : {}),
  });

export function formatDateShort(ts: number): string {
  const d = new Date(ts * 1000);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");

  return `${mm}/${dd}`;
}

export const formatTimestamp = (
  ts: number,
  showDate = false,
  showSeconds = false,
): string =>
  showDate
    ? `${formatDateShort(ts)} ${formatClock(ts, showSeconds)}`
    : formatClock(ts, showSeconds);

export function formatSeriesValue(value: number, unit: SeriesUnit): string {
  if (!Number.isFinite(value)) {
    return "-";
  }
  switch (unit) {
    case "ms": {
      return value < 10 ? `${value.toFixed(1)} ms` : `${Math.round(value)} ms`;
    }
    case "%": {
      return `${value.toFixed(1)}%`;
    }
    case "bytes": {
      return formatBytes(value);
    }
    case "bps": {
      return formatBps(value);
    }
    case "celsius": {
      return `${value.toFixed(1)} °C`;
    }
    case "days": {
      return `${Math.round(value)}d`;
    }
    case "count": {
      return Number.isInteger(value) ? String(value) : value.toFixed(1);
    }
  }
}

export const formatSeriesWithLoss = (
  value: number,
  unit: SeriesUnit,
  lossPct?: number,
): string =>
  `${formatSeriesValue(value, unit)}${lossPct && lossPct > 0 ? `, ${Math.round(lossPct)}% loss` : ""}`;

export function splitAlertLabel(
  targetType: TargetType,
  label: string,
): { kind: string; scope: string | null; subject: string } {
  if (targetType === "monitor") {
    return {
      kind: "Monitor",
      scope: null,
      subject: label.replace(/^Monitor:\s*/i, ""),
    };
  }
  if (targetType === "job") {
    return {
      kind: "Job",
      scope: "Job",
      subject: label.replace(/^Job:\s*/i, ""),
    };
  }
  const sep = label.indexOf(": ");

  return sep > 0
    ? {
        kind: "Node",
        scope: label.slice(0, sep),
        subject: label.slice(sep + 2),
      }
    : { kind: "Node", scope: null, subject: label };
}

export const incidentTargetPath = (
  targetType: TargetType,
  targetId: string,
): string =>
  targetType === "node"
    ? `/admin/nodes/${encodeURIComponent(targetId)}`
    : targetType === "monitor"
      ? "/admin/monitors"
      : "/admin/jobs";

export interface DiskSummary {
  label: string | null;
  used_bytes: number;
  total_bytes: number;
  pct: number | null;
  status: HealthStatus;
  error: string | null;
  is_sum: boolean;
}

function singleMountSummary(m: MountSnapshot): DiskSummary {
  const pct =
    m.total_bytes > 0 ? clampPct((m.used_bytes / m.total_bytes) * 100) : null;

  return {
    label: m.label ?? m.path,
    used_bytes: m.used_bytes,
    total_bytes: m.total_bytes,
    pct,
    status: m.status,
    error: m.total_bytes > 0 ? null : (m.summary ?? "Unavailable"),
    is_sum: false,
  };
}

export function summarizeDisk(
  mounts: readonly MountSnapshot[],
  primaryMount?: string | null,
): DiskSummary | null {
  if (mounts.length === 0) {
    return null;
  }
  if (primaryMount) {
    const selected = mounts.find((m) => m.path === primaryMount);
    if (selected) {
      return singleMountSummary(selected);
    }
  }
  if (mounts.length === 1) {
    return singleMountSummary(mounts[0]);
  }

  const status = worstHealthStatus(mounts.map((m) => m.status));
  const sized = mounts.filter((m) => m.total_bytes > 0);
  if (sized.length === 0) {
    return {
      label: null,
      used_bytes: 0,
      total_bytes: 0,
      pct: null,
      status,
      error: mounts[0].summary ?? "Unavailable",
      is_sum: true,
    };
  }
  const used = sized.reduce((sum, m) => sum + m.used_bytes, 0);
  const total = sized.reduce((sum, m) => sum + m.total_bytes, 0);

  return {
    label: null,
    used_bytes: used,
    total_bytes: total,
    pct: clampPct((used / total) * 100),
    status,
    error: null,
    is_sum: true,
  };
}

export function computeNetRates(
  prev: {
    rxBytes: number | null;
    txBytes: number | null;
    at: number | null;
    rxBps: number | null;
    txBps: number | null;
  } | null,
  rxBytes: number,
  txBytes: number,
  now: number,
): { rxBps: number | null; txBps: number | null } {
  if (!prev) {
    return { rxBps: null, txBps: null };
  }
  if (
    prev.rxBytes === null ||
    prev.txBytes === null ||
    prev.at === null ||
    now <= prev.at ||
    rxBytes < prev.rxBytes ||
    txBytes < prev.txBytes
  ) {
    return { rxBps: prev.rxBps, txBps: prev.txBps };
  }
  const dt = now - prev.at;

  return {
    rxBps: (rxBytes - prev.rxBytes) / dt,
    txBps: (txBytes - prev.txBytes) / dt,
  };
}
