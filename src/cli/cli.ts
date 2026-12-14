import fs from "node:fs";

import { completionsPlugin } from "@clerc/plugin-completions";
import type {
  CustomRuleDescriptor,
  FlagsDefinition,
  Scope,
  Theme,
} from "clerc";
import {
  ClercError,
  Complete,
  MissingRequiredFlagError,
  RuleError,
  Types,
  clerc,
} from "clerc";

import manifest from "../../package.json" with { type: "json" };
import type { TickReport } from "../domain/tick.ts";
import { runDatabaseMigrations, startNodeServer } from "../node.ts";
import type {
  DashboardSnapshot,
  IncidentReportImpact,
  IncidentReportStatus,
  MaintenanceInput,
  MaintenanceTarget,
  MonitorInput,
  TargetType,
} from "../shared/index.ts";
import {
  PERMANENT_MUTE_UNTIL,
  formatDuration,
  isPermanentMute,
  pairIncidentEvents,
  unixNow,
} from "../shared/index.ts";
import { parseTimestampSecs } from "../validation.ts";
import {
  renderBanner,
  renderIncidentHistoryTable,
  renderIncidentReportsTable,
  renderIncidentsList,
  renderJobDetail,
  renderJobsTable,
  renderMaintenancesTable,
  renderMonitorDetail,
  renderMonitorsTable,
  renderNodeDetail,
  renderNodesTable,
  renderPasskeysTable,
  renderSection,
  renderSettingsDetail,
  renderStatusOverview,
} from "./format.ts";
import type { AdminRequestFn } from "./sync.ts";
import {
  applySyncPlan,
  computeSyncPlan,
  parseSyncSpec,
  renderSyncPlan,
} from "./sync.ts";

interface ResolvedAuth {
  server: string;
  token: string;
}

interface AdminState {
  request: AdminRequestFn;
  fetchSnapshot: () => Promise<DashboardSnapshot>;
}

interface SettingsPatchResponse {
  auto_register: boolean;
  enrollment_token: string | null;
  global_muted_until: number;
}

function resolveAuth(
  flags: { server?: string; token?: string; tokenFile?: string },
  fallbackServer?: string,
): ResolvedAuth {
  const server = (flags.server ?? fallbackServer)?.trim().replace(/\/+$/, "");
  if (!server) {
    throw new MissingRequiredFlagError(
      ["server"],
      [
        "provide '--server', set UPTARN_SERVER, or declare 'hub_url' in the sync file",
      ],
    );
  }
  const token =
    flags.token ??
    (flags.tokenFile ? fs.readFileSync(flags.tokenFile, "utf8").trim() : "");
  if (!token) {
    throw new RuleError(`token file '${flags.tokenFile}' is empty`).addHint(
      "write your admin token to the file or pass '--token'",
    );
  }

  return { server, token };
}

const createAdminRequester = (
  auth: ResolvedAuth,
  signal?: AbortSignal,
): AdminRequestFn =>
  async function adminRequest<T>(
    method: string,
    apiPath: string,
    body?: unknown,
  ): Promise<T> {
    const url = `${auth.server}${apiPath}`;
    const headers: Record<string, string> = {
      "Authorization": `Bearer ${auth.token}`,
      "User-Agent": `uptarn-cli/${manifest.version}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let detail = text;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed.error) {
          detail = parsed.error;
        }
      } catch {
        // Keep raw body text when response is not JSON.
      }

      const hints: string[] = [];
      if (response.status === 401 || response.status === 403) {
        hints.push("check '--token', '--token-file', or UPTARN_ADMIN_TOKEN");
      }

      throw new ClercError(
        detail || response.statusText || `HTTP ${response.status}`,
        {
          code: "ERR_HUB_REQUEST",
          detail: `${method} ${url} (${response.status})`,
          hints,
        },
      );
    }

    return await response.json();
  };

function emitJsonOr(
  ctx: { flags: { json?: boolean }; log: { raw: (s: string) => unknown } },
  data: unknown,
  onHuman: () => void,
): void {
  if (ctx.flags.json) {
    ctx.log.raw(JSON.stringify(data, null, 2));

    return;
  }
  onHuman();
}

const nonEmptyString = Types.String({ trim: true, nonEmpty: true });
const monitorMethodType = Types.Enum("GET", "HEAD", "POST");
const onOffType = Types.Enum("on", "off");
const targetTypeArg = Types.Enum("node", "monitor", "job");
const nonNegativeInt = Types.Integer({ min: 0 });
const httpStatusCode = Types.Integer({ min: 100, max: 599 });
const monitorIntervalSecs = Types.Integer({ min: 30, max: 86_400 });
const monitorTimeoutMs = Types.Integer({ min: 500, max: 30_000 });
const nodeGraceSecs = Types.Integer({ min: 10, max: 604_800 });
const monitorFailureThresholdAdd = Types.Integer({ min: 1, max: 10 });
const monitorFailureThresholdEdit = Types.Integer({ min: 0, max: 10 });

const tokenAuthFlags = {
  token: {
    type: nonEmptyString,
    placeholder: "<token>",
    env: "UPTARN_ADMIN_TOKEN",
    group: "auth",
    description: "Admin Bearer token",
  },
  tokenFile: {
    type: nonEmptyString,
    placeholder: "<path>",
    env: "UPTARN_ADMIN_TOKEN_FILE",
    group: "auth",
    complete: Complete.file(),
    description: "Path to a file containing the admin Bearer token",
  },
} as const satisfies FlagsDefinition;

const jsonFlag = {
  json: { type: Boolean, description: "Output raw JSON" },
} as const satisfies FlagsDefinition;

const targetFlagComplete = Complete.list(
  [
    { value: "monitor:", description: "Monitor target (monitor:<id>)" },
    { value: "node:", description: "Node target (node:<id>)" },
  ],
  { noSpace: true },
);

const parseTargetFlags = (
  rawTargets: readonly string[] | undefined,
): MaintenanceTarget[] =>
  (rawTargets ?? []).map((raw) => {
    const sep = raw.indexOf(":");
    const kind = sep > 0 ? raw.slice(0, sep) : "";
    const id = sep > 0 ? raw.slice(sep + 1).trim() : "";
    if ((kind !== "monitor" && kind !== "node") || !id) {
      throw new RuleError(
        `invalid --target '${raw}'; expected monitor:<id> or node:<id>`,
      ).addHint("example: --target monitor:blog --target node:homelab");
    }

    return { type: kind, id };
  });

function probeFlags(mode: "add" | "edit") {
  const isAdd = mode === "add";
  const group = isAdd ? undefined : "monitorFields";

  return {
    group: {
      type: isAdd ? nonEmptyString : String,
      placeholder: "<name>",
      group,
      description: isAdd
        ? "Optional group name"
        : "Group name (pass empty string to clear)",
    },
    publicUrl: {
      type: isAdd ? nonEmptyString : String,
      placeholder: "<url>",
      group,
      description: isAdd
        ? "Optional clickable URL shown on the status page"
        : "Public link URL (pass empty string to clear)",
    },
    method: {
      type: monitorMethodType,
      default: isAdd ? ("GET" as const) : undefined,
      group,
      description: "HTTP probe method (GET, HEAD, POST)",
    },
    statusMin: {
      type: httpStatusCode,
      group,
      description: `Minimum accepted HTTP status code${isAdd ? " (default: 200)" : ""}`,
    },
    statusMax: {
      type: httpStatusCode,
      group,
      description: `Maximum accepted HTTP status code${isAdd ? " (default: 299)" : ""}`,
    },
    body: {
      type: String,
      group,
      description: isAdd
        ? "Substring required in the response body"
        : "Required response body substring (empty to clear)",
    },
    interval: {
      type: monitorIntervalSecs,
      group,
      description: `Probe interval in seconds${isAdd ? " (default: 60)" : ""}`,
    },
    timeout: {
      type: monitorTimeoutMs,
      group,
      description: `Probe timeout in milliseconds${isAdd ? " (default: 8000)" : ""}`,
    },
    failureThreshold: {
      type: isAdd ? monitorFailureThresholdAdd : monitorFailureThresholdEdit,
      group,
      description: isAdd
        ? "Consecutive failures before alerting (1-10, default: global setting)"
        : "Consecutive failures before alerting (1-10, or 0 to use global default)",
    },
  } as const satisfies FlagsDefinition;
}

const statusRangeRule: CustomRuleDescriptor<
  any,
  { statusMin?: number; statusMax?: number }
> = {
  description: "--status-max must be >= --status-min",
  check({ flags }) {
    if (
      flags.statusMin !== undefined &&
      flags.statusMax !== undefined &&
      flags.statusMax < flags.statusMin
    ) {
      return {
        message:
          "'--status-max' must be greater than or equal to '--status-min'",
        detail: `received status-min=${flags.statusMin}, status-max=${flags.statusMax}`,
        hints: [
          `try '--status-min ${flags.statusMax} --status-max ${flags.statusMin}'`,
        ],
      };
    }
  },
};

type AdminScope = Scope<any, AdminState>;

interface ResourceOpts<T> {
  label: string;
  apiBase: string;
  arg?: "id" | "key";
  argDesc: string;
  listDesc: string;
  empty: string;
  pick: (snap: DashboardSnapshot) => readonly T[];
  renderList: (theme: Theme, items: readonly T[], now: number) => string;
  show?: {
    description: string;
    find: (snap: DashboardSnapshot, id: string) => T | undefined;
    render: (theme: Theme, item: T, now: number) => string;
  };
  order?: {
    description: string;
    itemDesc: string;
  };
  rmDesc: string;
}

function addResourceCmds<T>(sub: AdminScope, opts: ResourceOpts<T>) {
  const argName = opts.arg ?? "id";

  sub.command("ls", {
    default: true,
    description: opts.listDesc,
    flags: jsonFlag,
    async run(ctx) {
      const data = await ctx.state.fetchSnapshot();
      const items = opts.pick(data);
      emitJsonOr(ctx, items, () => {
        ctx.log.raw(
          items.length === 0
            ? `  ${ctx.log.theme.muted(opts.empty)}`
            : opts.renderList(ctx.log.theme, items, data.now || unixNow()),
        );
      });
    },
  });

  function addTargetCmd(
    verb: "show" | "rm",
    description: string,
    flags: typeof jsonFlag | undefined,
    handler: (
      ctx: {
        state: AdminState;
        flags: { json?: boolean };
        log: {
          raw: (s: string) => unknown;
          success: (s: string) => unknown;
          theme: Theme;
        };
      },
      targetId: string,
    ) => Promise<void>,
  ) {
    if (argName === "key") {
      sub.command(`${verb} <key>`, {
        description,
        args: { key: { description: opts.argDesc } },
        flags,
        run: (ctx) => handler(ctx, ctx.args.key),
      });
    } else {
      sub.command(`${verb} <id>`, {
        description,
        args: { id: { description: opts.argDesc } },
        flags,
        run: (ctx) => handler(ctx, ctx.args.id),
      });
    }
  }

  if (opts.show) {
    const show = opts.show;
    addTargetCmd("show", show.description, jsonFlag, async (ctx, id) => {
      const data = await ctx.state.fetchSnapshot();
      const item = show.find(data, id);
      if (!item) {
        throw new ClercError(
          `${opts.label[0].toUpperCase()}${opts.label.slice(1)} "${id}" not found`,
          {
            code: "ERR_NOT_FOUND",
            hints: [
              `run 'uptarn ${opts.label} ls' to list available ${opts.label}s`,
            ],
          },
        );
      }
      emitJsonOr(ctx, item, () => {
        ctx.log.raw(show.render(ctx.log.theme, item, data.now || unixNow()));
      });
    });
  }

  if (opts.order) {
    sub.command("order <ids...>", {
      description: opts.order.description,
      args: {
        ids: {
          unique: true,
          minItems: 1,
          maxItems: 500,
          description: opts.order.itemDesc,
        },
      },
      async run(ctx) {
        await ctx.state.request("PUT", `${opts.apiBase}/order`, {
          ids: ctx.args.ids,
        });
        ctx.log.success(
          `Updated display order for ${ctx.args.ids.length} ${opts.label}(s).`,
        );
      },
    });
  }

  addTargetCmd("rm", opts.rmDesc, undefined, async (ctx, id) => {
    await ctx.state.request(
      "DELETE",
      `${opts.apiBase}/${encodeURIComponent(id)}`,
    );
    ctx.log.success(`Removed ${opts.label} ${ctx.log.theme.bold(id)}.`);
  });
}

export function createCli() {
  const cli = clerc({
    name: "uptarn",
    description: manifest.description,
    version: manifest.version,
    examples: [
      ["$ uptarn status", "Show hub overview, nodes, monitors, and incidents"],
      [
        "$ uptarn sync uptarn.json --dry-run",
        "Preview declarative hub sync changes",
      ],
      [
        "$ uptarn monitor add Blog https://example.com --public-url https://example.com",
        "Create a hub-managed HTTP monitor",
      ],
      [
        "$ uptarn monitor edit blog --interval 120 --public on",
        "Update specific monitor fields",
      ],
      [
        "$ uptarn serve --port 8787 --db ./uptarn.db",
        "Run the portable SQLite hub server",
      ],
    ],
  })
    .groups({
      commands: {
        sync: "Declarative Sync",
        admin: "Administration",
        server: "Server",
      },
      flags: { auth: "Authentication" },
    })
    .use(completionsPlugin());

  cli.command("sync <file>", {
    description: "Reconcile hub configuration from a declarative JSON file",
    group: "sync",
    args: {
      file: {
        description: "Path to declarative Uptarn JSON config",
        complete: Complete.file("json"),
      },
    },
    flags: {
      server: {
        type: nonEmptyString,
        placeholder: "<url>",
        env: "UPTARN_SERVER",
        group: "auth",
        description: "Base URL of the Uptarn hub (overrides hub_url in config)",
      },
      ...tokenAuthFlags,
      dryRun: {
        type: Boolean,
        short: "n",
        description: "Show planned changes without mutating the hub",
      },
      prune: {
        type: Boolean,
        description: "Delete hub-managed monitors not declared in the file",
      },
      ...jsonFlag,
    },
    rules: (r) => [r.oneOf(r.flag("token"), r.flag("tokenFile"))],
    async run(ctx) {
      const spec = parseSyncSpec(
        JSON.parse(fs.readFileSync(ctx.args.file, "utf8")) as unknown,
      );
      const auth = resolveAuth(ctx.flags, spec.hub_url);
      const request = createAdminRequester(auth, ctx.signal);
      const snapshot = await request<DashboardSnapshot>(
        "GET",
        "/api/v1/admin/snapshot",
      );
      const plan = computeSyncPlan(snapshot, spec, { prune: ctx.flags.prune });
      const shouldApply = !ctx.flags.dryRun && plan.hasChanges;

      if (ctx.flags.json) {
        const appliedResult = shouldApply
          ? await applySyncPlan(request, plan)
          : null;
        ctx.log.raw(
          JSON.stringify(
            {
              server: auth.server,
              dry_run: Boolean(ctx.flags.dryRun),
              applied: shouldApply,
              plan,
              ...(appliedResult && appliedResult.createdJobs.length > 0
                ? { created_jobs: appliedResult.createdJobs }
                : {}),
            },
            null,
            2,
          ),
        );

        return;
      }

      ctx.log.raw(
        renderBanner(
          ctx.log.theme,
          ctx.flags.dryRun ? "Uptarn Plan" : "Uptarn Sync",
          auth.server,
        ),
      );
      ctx.log.raw(
        renderSyncPlan(ctx.log.theme, plan, { dryRun: ctx.flags.dryRun }),
      );
      if (shouldApply) {
        const appliedResult = await applySyncPlan(request, plan);
        ctx.log.success("Applied changes to hub.");
        for (const created of appliedResult.createdJobs) {
          ctx.log.raw(
            `  Ping URL (${ctx.log.theme.bold(created.key)})  ${ctx.log.theme.warn(created.ping_url)}`,
          );
        }
      }
    },
  });

  const admin = cli
    .scope({ group: "admin" })
    .flags({
      server: {
        type: nonEmptyString,
        placeholder: "<url>",
        env: "UPTARN_SERVER",
        required: true,
        group: "auth",
        description: "Base URL of the Uptarn hub",
      },
      ...tokenAuthFlags,
    })
    .rules((r) => [r.oneOf(r.flag("token"), r.flag("tokenFile"))])
    .middleware((ctx, next) => {
      const request = createAdminRequester(resolveAuth(ctx.flags), ctx.signal);

      return next({
        request,
        fetchSnapshot: () =>
          request<DashboardSnapshot>("GET", "/api/v1/admin/snapshot"),
      });
    });

  admin.command("status", {
    description: "Show hub overview, nodes, monitors, jobs, and incidents",
    flags: jsonFlag,
    async run(ctx) {
      const data = await ctx.state.fetchSnapshot();
      emitJsonOr(ctx, data, () => {
        ctx.log.raw(
          renderStatusOverview(ctx.log.theme, data, data.now || unixNow()),
        );
      });
    },
  });

  // ── node ──
  const node = admin.subcommand("node", {
    description: "Manage registered nodes",
  });
  addResourceCmds(node, {
    label: "node",
    apiBase: "/api/v1/admin/nodes",
    argDesc: "Node identifier",
    listDesc: "List all registered nodes",
    empty: "No nodes registered.",
    pick: (d) => d.nodes,
    renderList: renderNodesTable,
    show: {
      description: "Show detailed telemetry and configuration for a node",
      find: (d, id) => d.nodes.find((n) => n.id === id),
      render: renderNodeDetail,
    },
    order: {
      description: "Set display order for nodes",
      itemDesc: "Ordered list of node identifiers",
    },
    rmDesc: "Delete a registered node and its telemetry",
  });
  node.command("add <id>", {
    description: "Register a new node and issue its ingest token",
    args: { id: { description: "Unique node identifier" } },
    flags: {
      label: { type: String, description: "Human-readable node label" },
      group: {
        type: nonEmptyString,
        placeholder: "<name>",
        description: "Optional group name",
      },
      interval: {
        type: Types.Integer({ min: 10, max: 86_400 }),
        description: "Expected report interval in seconds",
      },
      grace: {
        type: Types.Integer({ min: 10, max: 604_800 }),
        description: "Offline grace period in seconds",
      },
      public: {
        type: Boolean,
        description: "Show this node on the public status page",
      },
      ...jsonFlag,
    },
    async run(ctx) {
      const res = await ctx.state.request<{
        id: string;
        label: string;
        token: string;
      }>("POST", "/api/v1/admin/nodes", {
        id: ctx.args.id,
        label: ctx.flags.label,
        group: ctx.flags.group,
        interval_secs: ctx.flags.interval,
        grace_secs: ctx.flags.grace,
        is_public: ctx.flags.public,
      });
      emitJsonOr(ctx, res, () => {
        ctx.log
          .success(
            `Registered node ${ctx.log.theme.bold(res.id)} (${res.label})`,
          )
          .line(`Token  ${ctx.log.theme.warn(res.token)}`);
      });
    },
  });
  node.command("public <id> <state>", {
    description: "Set a node's public status page visibility (on/off)",
    args: {
      id: { description: "Node identifier" },
      state: { type: onOffType, description: "Visibility: on or off" },
    },
    async run(ctx) {
      const isPublic = ctx.args.state === "on";
      await ctx.state.request(
        "PATCH",
        `/api/v1/admin/nodes/${encodeURIComponent(ctx.args.id)}`,
        { is_public: isPublic },
      );
      ctx.log.success(
        `Node ${ctx.log.theme.bold(ctx.args.id)} is now ${isPublic ? ctx.log.theme.accent("public") : ctx.log.theme.muted("private")}.`,
      );
    },
  });
  node.command("group <id> <group>", {
    description: "Set or clear a node's group (pass empty string to ungroup)",
    args: {
      id: { description: "Node identifier" },
      group: { description: "Group name, or empty string to clear" },
    },
    async run(ctx) {
      const group = ctx.args.group.trim() || null;
      await ctx.state.request(
        "PATCH",
        `/api/v1/admin/nodes/${encodeURIComponent(ctx.args.id)}`,
        { group },
      );
      ctx.log.success(
        group
          ? `Node ${ctx.log.theme.bold(ctx.args.id)} assigned to group ${ctx.log.theme.accent(group)}.`
          : `Cleared group for node ${ctx.log.theme.bold(ctx.args.id)}.`,
      );
    },
  });
  node.command("disk <id> <mount>", {
    description:
      "Set the disk summary source for a node ('sum' or a mount path)",
    args: {
      id: { description: "Node identifier" },
      mount: {
        description: "'sum' for all mounts, or a mount path like '/'",
        complete: Complete.list([
          { value: "sum", description: "Sum of all mounts" },
        ]),
      },
    },
    async run(ctx) {
      const primaryMount =
        ctx.args.mount === "sum" ? null : ctx.args.mount.trim();
      await ctx.state.request(
        "PATCH",
        `/api/v1/admin/nodes/${encodeURIComponent(ctx.args.id)}`,
        { primary_mount: primaryMount },
      );
      ctx.log.success(
        primaryMount
          ? `Node ${ctx.log.theme.bold(ctx.args.id)} disk summary set to ${ctx.log.theme.accent(primaryMount)}.`
          : `Node ${ctx.log.theme.bold(ctx.args.id)} disk summary set to sum of all mounts.`,
      );
    },
  });
  node.command("grace <id> <seconds>", {
    description: "Set a node's offline grace period in seconds (10-604800)",
    args: {
      id: { description: "Node identifier" },
      seconds: {
        type: nodeGraceSecs,
        description: "Grace period in seconds",
      },
    },
    async run(ctx) {
      await ctx.state.request(
        "PATCH",
        `/api/v1/admin/nodes/${encodeURIComponent(ctx.args.id)}`,
        { grace_secs: ctx.args.seconds },
      );
      ctx.log.success(
        `Node ${ctx.log.theme.bold(ctx.args.id)} grace period set to ${ctx.log.theme.accent(formatDuration(ctx.args.seconds))}.`,
      );
    },
  });
  node.command("rotate <id>", {
    description: "Rotate a node's ingest Bearer token",
    args: { id: { description: "Node identifier" } },
    flags: jsonFlag,
    async run(ctx) {
      const res = await ctx.state.request<{ id: string; token: string }>(
        "POST",
        `/api/v1/admin/nodes/${encodeURIComponent(ctx.args.id)}/rotate-token`,
      );
      emitJsonOr(ctx, res, () => {
        ctx.log
          .success(`Rotated token for ${ctx.log.theme.bold(res.id)}`)
          .line(`Token  ${ctx.log.theme.warn(res.token)}`);
      });
    },
  });

  // ── monitor ──
  const monitor = admin
    .subcommand("monitor", {
      aliases: ["mon"],
      description: "Manage HTTP monitors",
    })
    .groups({ flags: { monitorFields: "Monitor Fields" } });
  addResourceCmds(monitor, {
    label: "monitor",
    apiBase: "/api/v1/admin/monitors",
    argDesc: "Monitor identifier",
    listDesc: "List all HTTP monitors",
    empty: "No monitors configured.",
    pick: (d) => d.monitors,
    renderList: (theme, items) => renderMonitorsTable(theme, items),
    show: {
      description: "Show status and configuration for an HTTP monitor",
      find: (d, id) => d.monitors.find((m) => m.id === id),
      render: renderMonitorDetail,
    },
    order: {
      description: "Set display order for HTTP monitors",
      itemDesc: "Ordered list of monitor identifiers",
    },
    rmDesc: "Delete a hub-managed HTTP monitor",
  });
  monitor.command("add <name> <url>", {
    description: "Create a hub-managed HTTP monitor",
    args: {
      name: { description: "Display name for the monitor" },
      url: { description: "HTTP(S) URL to probe" },
    },
    flags: {
      id: {
        type: nonEmptyString,
        description: "Optional custom monitor identifier",
      },
      ...probeFlags("add"),
      disabled: {
        type: Boolean,
        description: "Create the monitor in paused/disabled state",
      },
      private: {
        type: Boolean,
        description: "Hide the monitor from the public status page",
      },
      ...jsonFlag,
    },
    rules: [statusRangeRule],
    async run(ctx) {
      const payload: MonitorInput = {
        id: ctx.flags.id,
        name: ctx.args.name,
        group: ctx.flags.group,
        url: ctx.args.url,
        public_url: ctx.flags.publicUrl,
        method: ctx.flags.method,
        expected_status_min: ctx.flags.statusMin,
        expected_status_max: ctx.flags.statusMax,
        expected_body: ctx.flags.body,
        interval_secs: ctx.flags.interval,
        timeout_ms: ctx.flags.timeout,
        failure_threshold: ctx.flags.failureThreshold ?? null,
        enabled: !ctx.flags.disabled,
        is_public: !ctx.flags.private,
      };
      const res = await ctx.state.request<{ ok: boolean; id: string }>(
        "POST",
        "/api/v1/admin/monitors",
        payload,
      );
      emitJsonOr(ctx, res, () => {
        ctx.log.success(
          `Created monitor ${ctx.log.theme.bold(res.id)} (${ctx.args.name}).`,
        );
      });
    },
  });
  monitor.command("edit <id>", {
    description: "Update an existing hub-managed HTTP monitor",
    args: { id: { description: "Monitor identifier" } },
    flags: {
      name: {
        type: nonEmptyString,
        group: "monitorFields",
        description: "New display name",
      },
      url: {
        type: nonEmptyString,
        group: "monitorFields",
        description: "New probe URL",
      },
      ...probeFlags("edit"),
      enabled: {
        type: onOffType,
        group: "monitorFields",
        description: "Enable or pause probing (on/off)",
      },
      public: {
        type: onOffType,
        group: "monitorFields",
        description: "Public status page visibility (on/off)",
      },
      ...jsonFlag,
    },
    rules: [(r) => [r.atLeastOne(r.group("monitorFields"))], statusRangeRule],
    async run(ctx) {
      const snapshot = await ctx.state.fetchSnapshot();
      const existing = snapshot.monitors.find((m) => m.id === ctx.args.id);
      if (!existing) {
        throw new ClercError(`Monitor "${ctx.args.id}" not found`, {
          code: "ERR_NOT_FOUND",
          hints: ["run 'uptarn monitor ls' to list available monitors"],
        });
      }
      if (existing.managed_by_node_id || existing.probe.from !== "hub") {
        const hasHubOnlyFlag =
          ctx.flags.name !== undefined ||
          ctx.flags.url !== undefined ||
          ctx.flags.method !== undefined ||
          ctx.flags.statusMin !== undefined ||
          ctx.flags.statusMax !== undefined ||
          ctx.flags.body !== undefined ||
          ctx.flags.interval !== undefined ||
          ctx.flags.timeout !== undefined ||
          ctx.flags.enabled !== undefined;
        if (hasHubOnlyFlag) {
          throw new ClercError(
            `Monitor "${existing.id}" is managed by node "${existing.managed_by_node_id ?? "agent"}"`,
            {
              code: "ERR_AGENT_MANAGED",
              detail:
                "only '--group', '--public', '--public-url', and '--failure-threshold' can be updated on the hub",
              hints: [
                "update probe settings in the agent config or pass only hub-editable flags",
              ],
            },
          );
        }
        const patch: {
          is_public?: boolean;
          public_url?: string | null;
          group?: string | null;
          failure_threshold?: number | null;
        } = {};
        if (ctx.flags.public !== undefined) {
          patch.is_public = ctx.flags.public === "on";
        }
        if (ctx.flags.publicUrl !== undefined) {
          patch.public_url = ctx.flags.publicUrl.trim() || null;
        }
        if (ctx.flags.group !== undefined) {
          patch.group = ctx.flags.group.trim() || null;
        }
        if (ctx.flags.failureThreshold !== undefined) {
          patch.failure_threshold =
            ctx.flags.failureThreshold === 0
              ? null
              : ctx.flags.failureThreshold;
        }
        const res = await ctx.state.request<{ ok: boolean }>(
          "PATCH",
          `/api/v1/admin/monitors/${encodeURIComponent(existing.id)}`,
          patch,
        );
        emitJsonOr(ctx, res, () => {
          ctx.log.success(
            `Updated monitor ${ctx.log.theme.bold(existing.id)}.`,
          );
        });

        return;
      }

      const payload: MonitorInput = {
        id: existing.id,
        name: ctx.flags.name ?? existing.name,
        group:
          ctx.flags.group === undefined
            ? existing.group
            : ctx.flags.group.trim() || null,
        url: ctx.flags.url ?? existing.probe.url,
        public_url:
          ctx.flags.publicUrl === undefined
            ? existing.public_url
            : ctx.flags.publicUrl.trim() || null,
        method: ctx.flags.method ?? existing.probe.method,
        expected_status_min:
          ctx.flags.statusMin ?? existing.probe.expected_status_min,
        expected_status_max:
          ctx.flags.statusMax ?? existing.probe.expected_status_max,
        expected_body:
          ctx.flags.body === undefined
            ? existing.probe.expected_body
            : ctx.flags.body.trim() || null,
        interval_secs: ctx.flags.interval ?? existing.interval_secs,
        timeout_ms: ctx.flags.timeout ?? existing.probe.timeout_ms,
        failure_threshold:
          ctx.flags.failureThreshold === undefined
            ? existing.failure_threshold
            : ctx.flags.failureThreshold === 0
              ? null
              : ctx.flags.failureThreshold,
        enabled:
          ctx.flags.enabled === undefined
            ? existing.enabled
            : ctx.flags.enabled === "on",
        is_public:
          ctx.flags.public === undefined
            ? existing.is_public
            : ctx.flags.public === "on",
      };
      const res = await ctx.state.request<{ ok: boolean; id: string }>(
        "POST",
        "/api/v1/admin/monitors",
        payload,
      );
      emitJsonOr(ctx, res, () => {
        ctx.log.success(`Updated monitor ${ctx.log.theme.bold(res.id)}.`);
      });
    },
  });

  // ── job ──
  const job = admin
    .subcommand("job", {
      description: "Manage scheduled jobs",
    })
    .groups({ flags: { jobFields: "Job Fields" } });
  addResourceCmds(job, {
    label: "job",
    apiBase: "/api/v1/admin/jobs",
    arg: "key",
    argDesc: "Job key",
    listDesc: "List all jobs",
    empty: "No jobs configured.",
    pick: (d) => d.jobs,
    renderList: renderJobsTable,
    show: {
      description: "Show status and last run details for a job",
      find: (d, key) => d.jobs.find((j) => j.key === key),
      render: renderJobDetail,
    },
    rmDesc: "Delete a hub-managed push job and its incident state",
  });
  const jobIntervalSecs = Types.Integer({ min: 30, max: 2_592_000 });
  const jobGraceSecs = Types.Integer({ min: 30, max: 604_800 });
  job.command("add <label>", {
    description: "Create a hub-managed push job and issue its ping URL",
    args: { label: { description: "Display label for the job" } },
    flags: {
      key: {
        type: nonEmptyString,
        description: "Optional custom job key",
      },
      schedule: {
        type: nonEmptyString,
        description: "Optional human-readable schedule (e.g. 'Daily 03:00')",
      },
      interval: {
        type: jobIntervalSecs,
        description:
          "Optional watchdog interval in seconds (enables overdue alerts)",
      },
      grace: {
        type: jobGraceSecs,
        default: 3600,
        description: "Grace period before overdue in seconds (default: 3600)",
      },
      ...jsonFlag,
    },
    async run(ctx) {
      const res = await ctx.state.request<{
        key: string;
        label: string;
        token: string;
        ping_url: string;
      }>("POST", "/api/v1/admin/jobs", {
        key: ctx.flags.key,
        label: ctx.args.label,
        schedule: ctx.flags.schedule,
        interval_secs: ctx.flags.interval ?? null,
        grace_secs: ctx.flags.grace,
      });
      emitJsonOr(ctx, res, () => {
        ctx.log
          .success(`Created job ${ctx.log.theme.bold(res.key)} (${res.label})`)
          .line(`Ping URL  ${ctx.log.theme.warn(res.ping_url)}`);
      });
    },
  });
  job.command("edit <key>", {
    description: "Update a hub-managed push job",
    args: { key: { description: "Job key" } },
    flags: {
      label: {
        type: nonEmptyString,
        group: "jobFields",
        description: "New display label",
      },
      schedule: {
        type: String,
        group: "jobFields",
        description: "Schedule description (pass empty string to clear)",
      },
      interval: {
        type: nonNegativeInt,
        group: "jobFields",
        description: "Watchdog interval in seconds (0 disables overdue alerts)",
      },
      grace: {
        type: jobGraceSecs,
        group: "jobFields",
        description: "Grace period before overdue in seconds",
      },
      ...jsonFlag,
    },
    rules: [(r) => [r.atLeastOne(r.group("jobFields"))]],
    async run(ctx) {
      const patch = {
        ...(ctx.flags.label === undefined ? {} : { label: ctx.flags.label }),
        ...(ctx.flags.schedule === undefined
          ? {}
          : { schedule: ctx.flags.schedule.trim() || null }),
        ...(ctx.flags.interval === undefined
          ? {}
          : {
              interval_secs:
                ctx.flags.interval === 0 ? null : ctx.flags.interval,
            }),
        ...(ctx.flags.grace === undefined
          ? {}
          : { grace_secs: ctx.flags.grace }),
      };
      const res = await ctx.state.request<{ ok: boolean }>(
        "PATCH",
        `/api/v1/admin/jobs/${encodeURIComponent(ctx.args.key)}`,
        patch,
      );
      emitJsonOr(ctx, res, () => {
        ctx.log.success(`Updated job ${ctx.log.theme.bold(ctx.args.key)}.`);
      });
    },
  });
  job.command("rotate <key>", {
    description: "Rotate a push job's ping URL token",
    args: { key: { description: "Job key" } },
    flags: jsonFlag,
    async run(ctx) {
      const res = await ctx.state.request<{
        key: string;
        token: string;
        ping_url: string;
      }>(
        "POST",
        `/api/v1/admin/jobs/${encodeURIComponent(ctx.args.key)}/rotate-token`,
      );
      emitJsonOr(ctx, res, () => {
        ctx.log
          .success(`Rotated ping token for ${ctx.log.theme.bold(res.key)}`)
          .line(`Ping URL  ${ctx.log.theme.warn(res.ping_url)}`);
      });
    },
  });

  // ── incident ──
  const incCmd = admin.subcommand("incident", {
    aliases: ["inc"],
    description: "Inspect active incidents and incident history",
  });

  incCmd.command("ls", {
    default: true,
    description: "List active incidents and paired incident history",
    flags: {
      limit: {
        type: nonNegativeInt,
        default: 20,
        description: "Maximum number of recent history incidents to display",
      },
      ...jsonFlag,
    },
    async run(ctx) {
      const { theme } = ctx.log;
      const data = await ctx.state.fetchSnapshot();
      const activeKeys = new Set(data.incidents.map((i) => i.incident_key));
      const history = pairIncidentEvents(data.events, activeKeys).slice(
        0,
        ctx.flags.limit,
      );
      const reports = data.incident_reports ?? [];
      emitJsonOr(
        ctx,
        {
          incidents: data.incidents,
          incident_reports: reports,
          history,
          events: data.events,
        },
        () => {
          const now = data.now || unixNow();
          const sections = [
            renderSection(
              theme,
              "Active Incidents",
              `(${data.incidents.length})`,
            ),
            data.incidents.length === 0
              ? `  ${theme.success("No active incidents.")}`
              : renderIncidentsList(theme, data.incidents),
          ];
          if (reports.length > 0) {
            sections.push(
              renderSection(theme, "Incident Reports", `(${reports.length})`),
              renderIncidentReportsTable(theme, reports, now),
            );
          }
          sections.push(
            renderSection(theme, "History", `(${history.length})`),
            history.length === 0
              ? `  ${theme.muted("No incident history recorded.")}`
              : renderIncidentHistoryTable(theme, history, now),
          );
          ctx.log.raw(sections.join("\n"));
        },
      );
    },
  });

  incCmd.command("ack <key>", {
    description: "Acknowledge (or unacknowledge) an active incident",
    args: {
      key: { description: "Active incident key (from incident ls)" },
    },
    flags: {
      undo: {
        type: Boolean,
        default: false,
        description: "Clear acknowledgement instead of acknowledging",
      },
      ...jsonFlag,
    },
    async run(ctx) {
      const acknowledged = !ctx.flags.undo;
      const res = await ctx.state.request<{ acknowledged_at: number | null }>(
        "POST",
        "/api/v1/admin/incidents/ack",
        { incident_key: ctx.args.key, acknowledged },
      );
      emitJsonOr(ctx, { ok: true, ...res }, () => {
        ctx.log.success(
          acknowledged
            ? `Acknowledged ${ctx.args.key}`
            : `Cleared acknowledgement on ${ctx.args.key}`,
        );
      });
    },
  });

  incCmd.command("note <key> <message>", {
    description: "Add a timeline note to an auto-detected incident",
    args: {
      key: { description: "Incident key (from incident ls)" },
      message: { description: "Timeline note text" },
    },
    flags: {
      private: {
        type: Boolean,
        default: false,
        description: "Keep note internal (hide from public status page)",
      },
      ...jsonFlag,
    },
    async run(ctx) {
      const res = await ctx.state.request<{ note: { id: string } }>(
        "POST",
        "/api/v1/admin/incident-notes",
        {
          incident_key: ctx.args.key,
          message: ctx.args.message,
          is_public: !ctx.flags.private,
        },
      );
      emitJsonOr(ctx, res, () => {
        ctx.log.success(`Added note ${res.note.id} to ${ctx.args.key}`);
      });
    },
  });

  const incidentStatusType = Types.Enum<IncidentReportStatus>(
    "investigating",
    "identified",
    "monitoring",
    "resolved",
  );
  const incidentImpactType = Types.Enum<IncidentReportImpact>("minor", "major");

  incCmd.command("post", {
    description: "Post a manual incident report for the status page",
    flags: {
      id: { type: String, description: "Optional slug id" },
      title: { type: String, required: true, description: "Incident title" },
      message: { type: String, description: "Initial timeline update message" },
      status: {
        type: incidentStatusType,
        default: "investigating",
        description: "investigating, identified, monitoring, or resolved",
      },
      impact: {
        type: incidentImpactType,
        default: "minor",
        description: "minor or major",
      },
      private: {
        type: Boolean,
        default: false,
        description: "Keep internal (hide from public status page)",
      },
      target: {
        type: nonEmptyString,
        multiple: true,
        placeholder: "<type:id>",
        complete: targetFlagComplete,
        description:
          "Affected target as monitor:<id> or node:<id> (repeatable)",
      },
      ...jsonFlag,
    },
    async run(ctx) {
      const targets = parseTargetFlags(ctx.flags.target);
      const res = await ctx.state.request<{ id: string }>(
        "POST",
        "/api/v1/admin/incident-reports",
        {
          id: ctx.flags.id,
          title: ctx.flags.title,
          message: ctx.flags.message,
          status: ctx.flags.status,
          impact: ctx.flags.impact,
          is_public: !ctx.flags.private,
          targets,
        },
      );
      emitJsonOr(ctx, { ok: true, id: res.id }, () => {
        ctx.log.success(`Posted incident ${res.id}`);
      });
    },
  });

  incCmd.command("update <id>", {
    description: "Append a timeline update to a manual incident report",
    args: { id: { description: "Incident report id" } },
    flags: {
      message: {
        type: String,
        required: true,
        description: "Timeline update message",
      },
      status: {
        type: incidentStatusType,
        description:
          "New status (investigating, identified, monitoring, resolved)",
      },
      ...jsonFlag,
    },
    async run(ctx) {
      const res = await ctx.state.request(
        "POST",
        `/api/v1/admin/incident-reports/${encodeURIComponent(ctx.args.id)}/updates`,
        { message: ctx.flags.message, status: ctx.flags.status },
      );
      emitJsonOr(ctx, res, () => {
        ctx.log.success(`Updated incident ${ctx.args.id}`);
      });
    },
  });

  incCmd.command("rm <id>", {
    aliases: ["delete", "del"],
    description: "Delete a manual incident report",
    args: { id: { description: "Incident report id" } },
    flags: { ...jsonFlag },
    async run(ctx) {
      await ctx.state.request(
        "DELETE",
        `/api/v1/admin/incident-reports/${encodeURIComponent(ctx.args.id)}`,
      );
      emitJsonOr(ctx, { ok: true, id: ctx.args.id }, () => {
        ctx.log.success(`Deleted incident ${ctx.args.id}`);
      });
    },
  });

  incCmd.command("dismiss <key>", {
    description: "Dismiss an active automatic incident",
    args: { key: { description: "Incident key" } },
    flags: { ...jsonFlag },
    async run(ctx) {
      await ctx.state.request("POST", "/api/v1/admin/incidents/dismiss", {
        incident_key: ctx.args.key,
      });
      emitJsonOr(ctx, { ok: true, incident_key: ctx.args.key }, () => {
        ctx.log.success(`Dismissed incident ${ctx.args.key}`);
      });
    },
  });

  incCmd.command("rm-history <id>", {
    description: "Delete an automatic incident record from history",
    args: {
      id: {
        type: Types.Integer({ min: 1 }),
        description: "History event id",
      },
    },
    flags: { ...jsonFlag },
    async run(ctx) {
      const targetId = ctx.args.id;
      const snap = await ctx.state.fetchSnapshot();
      const activeKeys = new Set(snap.incidents.map((i) => i.incident_key));
      const matched = pairIncidentEvents(snap.events, activeKeys).find(
        (rec) => rec.id === targetId || rec.event_ids.includes(targetId),
      );
      const eventIds = matched ? matched.event_ids : [targetId];
      const res = await ctx.state.request<{ deleted: number }>(
        "POST",
        "/api/v1/admin/incidents/history/delete",
        { event_ids: eventIds },
      );
      emitJsonOr(ctx, { ok: true, deleted: res.deleted }, () => {
        ctx.log.success(`Deleted incident history #${targetId}`);
      });
    },
  });

  // ── mute / unmute ──
  const muteArgs = {
    targetType: { type: targetTypeArg, description: "node, monitor, or job" },
    targetId: { description: "Target identifier" },
  } as const;

  const applyMute = async (
    request: AdminRequestFn,
    targetType: TargetType,
    targetId: string,
    duration: number | "forever",
  ) =>
    request<{ muted_until: number }>(
      "POST",
      "/api/v1/admin/mute",
      duration === "forever"
        ? {
            target_type: targetType,
            target_id: targetId,
            muted_until: PERMANENT_MUTE_UNTIL,
          }
        : {
            target_type: targetType,
            target_id: targetId,
            duration_secs: duration,
          },
    );

  admin.command("mute <targetType> <targetId>", {
    description: "Mute or unmute notifications for a node, monitor, or job",
    args: muteArgs,
    flags: {
      duration: {
        type: nonNegativeInt,
        short: "d",
        default: 3600,
        description: "Mute duration in seconds (0 unmutes)",
      },
      forever: {
        type: Boolean,
        default: false,
        description: "Mute indefinitely until unmuted",
      },
    },
    async run(ctx) {
      const res = await applyMute(
        ctx.state.request,
        ctx.args.targetType,
        ctx.args.targetId,
        ctx.flags.forever ? "forever" : ctx.flags.duration,
      );
      ctx.log.success(
        res.muted_until === 0
          ? `Unmuted ${ctx.args.targetType} ${ctx.log.theme.bold(ctx.args.targetId)}.`
          : isPermanentMute(res.muted_until)
            ? `Muted ${ctx.args.targetType} ${ctx.log.theme.bold(ctx.args.targetId)} forever.`
            : `Muted ${ctx.args.targetType} ${ctx.log.theme.bold(ctx.args.targetId)} for ${ctx.flags.duration}s.`,
      );
    },
  });
  admin.command("unmute <targetType> <targetId>", {
    description: "Unmute notifications for a node, monitor, or job",
    args: muteArgs,
    async run(ctx) {
      await applyMute(
        ctx.state.request,
        ctx.args.targetType,
        ctx.args.targetId,
        0,
      );
      ctx.log.success(
        `Unmuted ${ctx.args.targetType} ${ctx.log.theme.bold(ctx.args.targetId)}.`,
      );
    },
  });

  // ── settings ──
  const settings = admin.subcommand("settings", {
    description: "Inspect and update hub runtime settings",
  });
  const patchSettings = (
    request: AdminRequestFn,
    body: Record<string, unknown>,
  ) => request<SettingsPatchResponse>("PATCH", "/api/v1/admin/settings", body);

  settings.command("show", {
    default: true,
    description: "Show current hub runtime settings",
    flags: jsonFlag,
    async run(ctx) {
      const data = await ctx.state.fetchSnapshot();
      emitJsonOr(ctx, data.settings, () => {
        ctx.log.raw(
          [
            renderBanner(ctx.log.theme, "Hub Settings"),
            renderSettingsDetail(
              ctx.log.theme,
              data.settings,
              data.now || unixNow(),
            ),
          ].join("\n"),
        );
      });
    },
  });
  settings.command("auto-register <state>", {
    description: "Enable or disable agent auto-registration (on/off)",
    args: {
      state: {
        type: onOffType,
        description: "Auto-registration state: on or off",
      },
    },
    flags: jsonFlag,
    async run(ctx) {
      const res = await patchSettings(ctx.state.request, {
        auto_register: ctx.args.state === "on",
      });
      emitJsonOr(ctx, res, () => {
        const { theme } = ctx.log;
        const msg = `Auto-registration is now ${res.auto_register ? theme.warn("enabled") : theme.muted("disabled")}.`;
        if (res.auto_register && res.enrollment_token) {
          ctx.log
            .success(msg)
            .line(`Enrollment token  ${theme.warn(res.enrollment_token)}`);
        } else {
          ctx.log.success(msg);
        }
      });
    },
  });
  settings.command("rotate-enroll", {
    description: "Rotate the agent auto-registration enrollment token",
    flags: jsonFlag,
    async run(ctx) {
      const res = await patchSettings(ctx.state.request, {
        rotate_enrollment_token: true,
      });
      emitJsonOr(ctx, res, () => {
        ctx.log
          .success("Rotated enrollment token.")
          .line(
            `Enrollment token  ${ctx.log.theme.warn(res.enrollment_token ?? "-")}`,
          );
      });
    },
  });
  settings.command("mute", {
    description: "Mute or unmute all notifications globally",
    flags: {
      duration: {
        type: nonNegativeInt,
        short: "d",
        default: 3600,
        description: "Global mute duration in seconds (0 unmutes)",
      },
      forever: {
        type: Boolean,
        default: false,
        description: "Mute indefinitely until unmuted",
      },
      ...jsonFlag,
    },
    async run(ctx) {
      const res = await patchSettings(
        ctx.state.request,
        ctx.flags.forever
          ? { global_muted_until: PERMANENT_MUTE_UNTIL }
          : { global_mute_secs: ctx.flags.duration },
      );
      emitJsonOr(ctx, res, () => {
        ctx.log.success(
          res.global_muted_until === 0
            ? "Unmuted global notifications."
            : isPermanentMute(res.global_muted_until)
              ? "Muted all notifications globally forever."
              : `Muted all notifications globally for ${ctx.flags.duration}s.`,
        );
      });
    },
  });

  // ── maintenance ──
  const maintenance = admin.subcommand("maintenance", {
    aliases: ["maint"],
    description: "Manage scheduled maintenance windows",
  });
  addResourceCmds(maintenance, {
    label: "maintenance",
    apiBase: "/api/v1/admin/maintenances",
    argDesc: "Maintenance identifier",
    listDesc: "List scheduled maintenance windows",
    empty: "No maintenance windows scheduled.",
    pick: (d) => d.maintenances,
    renderList: (theme, items) => renderMaintenancesTable(theme, items),
    rmDesc: "Delete a scheduled maintenance window",
  });
  maintenance.command("add <title>", {
    description: "Schedule a maintenance window",
    args: { title: { description: "Maintenance title" } },
    flags: {
      id: {
        type: nonEmptyString,
        description: "Optional custom maintenance identifier",
      },
      start: {
        type: nonEmptyString,
        required: true,
        placeholder: "<iso|unix>",
        description: "Start time (ISO-8601 or Unix timestamp in seconds)",
      },
      end: {
        type: nonEmptyString,
        required: true,
        placeholder: "<iso|unix>",
        description: "End time (ISO-8601 or Unix timestamp in seconds)",
      },
      body: {
        type: String,
        description: "Optional maintenance notes shown on the status page",
      },
      target: {
        type: nonEmptyString,
        multiple: true,
        placeholder: "<type:id>",
        complete: targetFlagComplete,
        description:
          "Affected target as monitor:<id> or node:<id> (repeatable; omit for all)",
      },
      ...jsonFlag,
    },
    async run(ctx) {
      const targets = parseTargetFlags(ctx.flags.target);
      const payload: MaintenanceInput = {
        id: ctx.flags.id,
        title: ctx.args.title,
        body: ctx.flags.body,
        starts_at: parseTimestampSecs(ctx.flags.start, "start"),
        ends_at: parseTimestampSecs(ctx.flags.end, "end"),
        targets,
      };
      const res = await ctx.state.request<{ ok: boolean; id: string }>(
        "POST",
        "/api/v1/admin/maintenances",
        payload,
      );
      emitJsonOr(ctx, res, () => {
        ctx.log.success(
          `Scheduled maintenance ${ctx.log.theme.bold(res.id)} (${ctx.args.title}).`,
        );
      });
    },
  });

  // ── passkey ──
  const passkey = admin.subcommand("passkey", {
    description: "Manage registered admin passkeys",
  });
  addResourceCmds(passkey, {
    label: "passkey",
    apiBase: "/api/v1/admin/passkeys",
    argDesc: "Passkey identifier",
    listDesc: "List registered WebAuthn passkeys",
    empty: "No passkeys registered.",
    pick: (d) => d.passkeys,
    renderList: renderPasskeysTable,
    rmDesc: "Delete a registered WebAuthn passkey",
  });

  // ── tick & notify ──
  admin.command("tick", {
    description: "Trigger an immediate hub tick and force-probe monitors",
    flags: jsonFlag,
    async run(ctx) {
      const res = await ctx.state.request<TickReport>(
        "POST",
        "/api/v1/admin/tick",
      );
      emitJsonOr(ctx, res, () => {
        ctx.log.success(
          `Tick completed: ${res.probed_monitors} monitors probed, ${res.evaluated_nodes} nodes evaluated, ${res.evaluated_jobs} jobs evaluated.`,
        );
      });
    },
  });
  admin
    .subcommand("notify", { description: "Manage notification channels" })
    .command("test", {
      description: "Send a test notification to configured IM channels",
      flags: jsonFlag,
      async run(ctx) {
        const res = await ctx.state.request<{
          delivery: Record<string, string>;
        }>("POST", "/api/v1/admin/notifications/test");
        emitJsonOr(ctx, res, () => {
          const entries = Object.entries(res.delivery);
          if (entries.length === 0) {
            ctx.log.warn("No notification channels configured.");

            return;
          }
          ctx.log.success(
            `Test notification sent: ${entries.map(([k, v]) => `${k}=${v}`).join(", ")}`,
          );
        });
      },
    });

  // ── server ──
  const server = cli.scope({ group: "server" }).flags({
    db: {
      type: nonEmptyString,
      placeholder: "<path>",
      env: "UPTARN_DB_PATH",
      default: "./uptarn.db",
      complete: Complete.file("db", "sqlite", "sqlite3"),
      description: "Local SQLite database path",
    },
  });
  server.command("serve", {
    description: "Run the portable Node.js + SQLite Uptarn hub server",
    flags: {
      host: {
        type: nonEmptyString,
        env: "HOST",
        default: "127.0.0.1",
        description: "Bind address",
      },
      port: {
        type: Types.Integer({ min: 1, max: 65_535 }),
        env: "PORT",
        default: 8787,
        description: "Bind port",
      },
      tickInterval: {
        type: nonNegativeInt,
        env: "TICK_INTERVAL_SECS",
        default: 60,
        description: "Periodic tick interval in seconds (0 disables)",
      },
    },
    async run(ctx) {
      const running = await startNodeServer({
        host: ctx.flags.host,
        port: ctx.flags.port,
        dbPath: ctx.flags.db,
        tickIntervalSecs: ctx.flags.tickInterval,
        env: { ...ctx.terminal.env },
      });

      const signal = ctx.signal;
      if (!signal) {
        return;
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();

          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      ctx.log.raw(
        JSON.stringify({
          message: "shutting down uptarn hub",
          reason:
            signal.reason instanceof Error
              ? signal.reason.message
              : String(signal.reason ?? "aborted"),
        }),
      );
      await running.close();
    },
  });
  server.command("migrate", {
    description: "Apply SQL migrations to a local SQLite database",
    async run(ctx) {
      const { applied, dbPath } = await runDatabaseMigrations(ctx.flags.db);
      if (applied.length === 0) {
        ctx.log.info(`Database (${dbPath}) is already up to date.`);
      } else {
        ctx.log.success(
          `Applied ${applied.length} migration(s) to ${dbPath}: ${applied.join(", ")}`,
        );
      }
    },
  });

  return cli;
}
