<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";

import NodeChartsGrid from "../components/nodes/NodeChartsGrid.vue";
import NodeTelemetryPanel from "../components/nodes/NodeTelemetryPanel.vue";
import ConfirmPopover from "../components/ui/ConfirmPopover.vue";
import MuteButton from "../components/ui/MuteButton.vue";
import PrivateIcon from "../components/ui/PrivateIcon.vue";
import StatusDot from "../components/ui/StatusDot.vue";
import {
  apiFetch,
  buildProbeCharts,
  collectGroups,
  formatAge,
  formatBps,
  formatBytes,
  formatDuration,
  formatUsage,
  memPercent,
  statusTextClass,
  summarizeDisk,
  useAction,
  useNodeHistory,
  usePageTitle,
  useSnapshot,
  useUptarnStore,
} from "../lib/index.ts";

const route = useRoute();
const router = useRouter();
const snap = useSnapshot();
const { busy, run } = useAction();
const { isDark, showIssuedToken } = useUptarnStore();

const nodeId = computed(() => String(route.params.id ?? ""));
const node = computed(
  () => snap.value.nodes.find((n) => n.id === nodeId.value) ?? null,
);
usePageTitle(() => node.value?.label ?? nodeId.value);
const memPct = computed(() =>
  node.value ? memPercent(node.value.system) : null,
);
const swapUsage = computed(() => {
  const sys = node.value?.system;

  return sys?.swap_total_bytes && sys.swap_used_bytes !== undefined
    ? formatUsage(sys.swap_used_bytes, sys.swap_total_bytes)
    : null;
});
const disk = computed(() =>
  node.value
    ? summarizeDisk(node.value.mounts, node.value.primary_mount)
    : null,
);

const {
  windowSecs,
  loadingWindow,
  history: activeHistory,
  probeHistory,
} = useNodeHistory(nodeId, node);

const nodeSeries = computed(() => node.value?.series ?? []);

const probeCharts = computed(() =>
  buildProbeCharts(
    nodeSeries.value,
    probeHistory.value,
    isDark.value,
    windowSecs.value > 86_400,
  ),
);

const scalarSeries = computed(() => {
  if (!node.value) {
    return [];
  }
  const charted = new Set(probeCharts.value.map((p) => p.series.key));

  return node.value.series.filter((s) => !charted.has(s.key));
});

const nodeUrl = (suffix = "") =>
  `/api/v1/admin/nodes/${encodeURIComponent(node.value!.id)}${suffix}`;

const groupPopoverOpen = ref(false);
const groupDraft = ref("");
const existingGroups = computed(() => collectGroups(snap.value.nodes));

watch(groupPopoverOpen, (isOpen) => {
  if (isOpen) {
    groupDraft.value = node.value?.group ?? "";
  }
});

const GRACE_PRESETS = [
  { label: "2m", secs: 120 },
  { label: "5m", secs: 300 },
  { label: "10m", secs: 600 },
  { label: "15m", secs: 900 },
] as const;

const gracePopoverOpen = ref(false);
const graceDraft = ref(120);

watch(gracePopoverOpen, (isOpen) => {
  if (isOpen) {
    graceDraft.value = node.value?.grace_secs ?? 120;
  }
});

const previewGraceSecs = computed(() => {
  const val = Number(graceDraft.value);

  return Number.isFinite(val) && val >= 10
    ? Math.min(604_800, Math.floor(val))
    : (node.value?.grace_secs ?? 120);
});

async function onSaveGrace(raw: number) {
  const n = node.value;
  if (!n || n.grace_managed) {
    return;
  }
  const secs = Math.min(604_800, Math.max(10, Math.floor(Number(raw))));
  if (!Number.isFinite(secs) || secs === n.grace_secs) {
    gracePopoverOpen.value = false;

    return;
  }
  const ok = await run(
    "grace",
    "Failed to update grace period",
    async () => {
      await apiFetch(nodeUrl(), "PATCH", { grace_secs: secs });

      return `Offline grace set to ${formatDuration(secs)}`;
    },
    true,
  );
  if (ok) {
    gracePopoverOpen.value = false;
  }
}

const trafficPopoverOpen = ref(false);
const resetDayDraft = ref(1);
const hasMonthlyTraffic = computed(
  () =>
    node.value?.month_rx_bytes !== null &&
    node.value?.month_rx_bytes !== undefined &&
    node.value.month_tx_bytes !== null &&
    node.value.month_tx_bytes !== undefined,
);

watch(trafficPopoverOpen, (isOpen) => {
  if (isOpen) {
    resetDayDraft.value = node.value?.traffic_reset_day ?? 1;
  }
});

async function onSaveResetDay() {
  const n = node.value;
  if (!n) {
    return;
  }
  const day = Math.min(
    31,
    Math.max(1, Math.floor(Number(resetDayDraft.value))),
  );
  if (!Number.isFinite(day) || day === (n.traffic_reset_day ?? 1)) {
    trafficPopoverOpen.value = false;

    return;
  }
  const ok = await run(
    "traffic-reset",
    "Failed to update reset day",
    async () => {
      await apiFetch(nodeUrl(), "PATCH", { traffic_reset_day: day });

      return `Traffic reset day set to ${day}`;
    },
    true,
  );
  if (ok) {
    trafficPopoverOpen.value = false;
  }
}

async function onSaveGroup(raw: string | null) {
  const n = node.value;
  if (!n) {
    return;
  }
  const next = raw?.trim() || null;
  if (next === n.group) {
    groupPopoverOpen.value = false;

    return;
  }
  const ok = await run(
    "group",
    "Failed to update group",
    async () => {
      await apiFetch(nodeUrl(), "PATCH", { group: next });

      return next ? `Group set to ${next}` : "Removed from group";
    },
    true,
  );
  if (ok) {
    groupPopoverOpen.value = false;
  }
}

const onTogglePublic = () =>
  node.value &&
  run(
    "public",
    "Failed to update visibility",
    async () => {
      const next = !node.value!.is_public;
      await apiFetch(nodeUrl(), "PATCH", { is_public: next });

      return next ? "Shown on status page" : "Hidden from status page";
    },
    true,
  );

function onSelectPrimaryMount(mountPath: string | null) {
  const n = node.value;
  if (!n || n.primary_mount === mountPath) {
    return;
  }
  const label =
    mountPath === null
      ? "Total"
      : (n.mounts.find((m) => m.path === mountPath)?.label ?? mountPath);
  void run(
    "disk",
    "Failed to update disk summary",
    async () => {
      await apiFetch(nodeUrl(), "PATCH", { primary_mount: mountPath });

      return `Disk summary set to ${label}`;
    },
    true,
  );
}

const diskMenuItems = computed(() => {
  const n = node.value;
  if (!n || n.mounts.length <= 1) {
    return [];
  }

  return [
    [
      {
        label: "Total (all mounts)",
        icon: n.primary_mount === null ? "i-lucide-check" : undefined,
        onSelect: () => onSelectPrimaryMount(null),
      },
    ],
    n.mounts.map((m) => ({
      label: m.label ?? m.path,
      icon: n.primary_mount === m.path ? "i-lucide-check" : undefined,
      onSelect: () => onSelectPrimaryMount(m.path),
    })),
  ];
});

const onRotateToken = () =>
  node.value &&
  run("rotate", "Token rotation failed", async () => {
    showIssuedToken(
      await apiFetch<{ id: string; token: string }>(
        nodeUrl("/rotate-token"),
        "POST",
      ),
    );
  });

async function onDelete() {
  const n = node.value;
  if (!n) {
    return;
  }
  const ok = await run(
    "delete",
    "Delete failed",
    async () => {
      await apiFetch(nodeUrl(), "DELETE");

      return `Deleted ${n.label}`;
    },
    true,
  );
  if (ok) {
    await router.push("/admin/nodes");
  }
}
</script>

<template>
  <div v-if="!node" class="space-y-4 py-12 text-center">
    <p class="text-sm text-muted">Node "{{ nodeId }}" was not found.</p>
    <UButton color="neutral" to="/admin/nodes" variant="soft">
      Back to nodes
    </UButton>
  </div>

  <div v-else class="space-y-8">
    <div class="space-y-3">
      <RouterLink
        class="inline-flex items-center gap-1.5 text-xs font-medium text-muted transition-colors hover:text-default"
        to="/admin/nodes"
      >
        <UIcon class="size-3.5" name="i-lucide-arrow-left" />
        Nodes
      </RouterLink>

      <div class="flex flex-wrap items-start justify-between gap-4">
        <div class="space-y-1">
          <div class="flex flex-wrap items-center gap-2.5">
            <StatusDot size-class="size-2.5" :status="node.overall_status" />
            <h1 class="text-2xl font-semibold tracking-tight">
              {{ node.label }}
            </h1>
            <span
              v-if="node.label.toLowerCase() !== node.id.toLowerCase()"
              class="font-mono text-sm text-dimmed"
            >
              {{ node.id }}
            </span>
            <PrivateIcon v-if="!node.is_public" />
          </div>
          <div
            class="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs text-muted tabular-nums"
          >
            <span v-if="node.system">
              Up {{ formatDuration(node.system.uptime_secs) }}
            </span>
            <span
              :class="
                node.overall_status === 'offline'
                  ? 'text-red-500 dark:text-red-400'
                  : ''
              "
            >
              Seen {{ formatAge(node.last_seen_at, snap.now) }}
            </span>
            <span v-if="node.agent_version">
              Agent {{ node.agent_version }}
            </span>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <UPopover v-model:open="groupPopoverOpen">
            <UButton
              color="neutral"
              icon="i-lucide-folder"
              :loading="busy === 'group'"
              size="xs"
              trailing-icon="i-lucide-chevron-down"
              variant="soft"
            >
              <span class="max-w-36 truncate">{{ node.group ?? "Group" }}</span>
            </UButton>
            <template #content>
              <div class="w-64 space-y-2.5 p-3">
                <form
                  class="flex items-center gap-1.5"
                  @submit.prevent="onSaveGroup(groupDraft)"
                >
                  <UInput
                    v-model="groupDraft"
                    aria-label="Group name"
                    class="flex-1"
                    :maxlength="40"
                    placeholder="Group name"
                    size="xs"
                  />
                  <UButton
                    color="primary"
                    :loading="busy === 'group'"
                    size="xs"
                    type="submit"
                  >
                    Save
                  </UButton>
                </form>

                <div
                  v-if="existingGroups.length > 0"
                  class="space-y-0.5 border-t border-default pt-2"
                >
                  <button
                    v-for="g in existingGroups"
                    :key="g"
                    class="flex w-full cursor-pointer items-center justify-between rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-elevated"
                    :class="
                      node.group === g
                        ? 'font-medium text-default'
                        : 'text-muted'
                    "
                    type="button"
                    @click="onSaveGroup(g)"
                  >
                    <span class="truncate">{{ g }}</span>
                    <UIcon
                      v-if="node.group === g"
                      class="size-3.5 shrink-0 text-primary"
                      name="i-lucide-check"
                    />
                  </button>
                </div>

                <div
                  v-if="node.group !== null"
                  class="border-t border-default pt-2"
                >
                  <UButton
                    block
                    color="neutral"
                    size="xs"
                    variant="ghost"
                    @click="onSaveGroup(null)"
                  >
                    Remove from group
                  </UButton>
                </div>
              </div>
            </template>
          </UPopover>

          <UTooltip v-if="node.grace_managed" text="Managed by agent config">
            <UButton
              color="neutral"
              disabled
              icon="i-lucide-timer"
              size="xs"
              variant="soft"
            >
              Grace {{ formatDuration(node.grace_secs) }}
            </UButton>
          </UTooltip>

          <UPopover v-else v-model:open="gracePopoverOpen">
            <UButton
              color="neutral"
              icon="i-lucide-timer"
              :loading="busy === 'grace'"
              size="xs"
              trailing-icon="i-lucide-chevron-down"
              variant="soft"
            >
              Grace {{ formatDuration(node.grace_secs) }}
            </UButton>
            <template #content>
              <form
                class="w-64 space-y-2.5 p-3"
                @submit.prevent="onSaveGrace(graceDraft)"
              >
                <div class="flex items-baseline justify-between gap-2">
                  <span class="text-xs font-medium text-default">
                    Offline grace (s)
                  </span>
                  <span class="font-mono text-[11px] text-dimmed tabular-nums">
                    Offline after
                    {{ formatDuration(node.interval_secs + previewGraceSecs) }}
                  </span>
                </div>
                <div class="flex items-center gap-1.5">
                  <UInput
                    v-model.number="graceDraft"
                    aria-label="Offline grace period in seconds"
                    class="flex-1 font-mono tabular-nums"
                    :max="604800"
                    :min="10"
                    required
                    size="xs"
                    type="number"
                  />
                  <UButton
                    color="primary"
                    :loading="busy === 'grace'"
                    size="xs"
                    type="submit"
                  >
                    Save
                  </UButton>
                </div>
                <div
                  class="flex items-center gap-1.5 border-t border-default pt-2"
                >
                  <UButton
                    v-for="preset in GRACE_PRESETS"
                    :key="preset.secs"
                    :color="
                      node.grace_secs === preset.secs ? 'primary' : 'neutral'
                    "
                    :disabled="busy === 'grace'"
                    size="xs"
                    type="button"
                    :variant="
                      node.grace_secs === preset.secs ? 'solid' : 'soft'
                    "
                    @click="onSaveGrace(preset.secs)"
                  >
                    {{ preset.label }}
                  </UButton>
                </div>
              </form>
            </template>
          </UPopover>

          <UTooltip
            :disabled="!node.public_managed"
            text="Managed by agent config"
          >
            <UButton
              color="neutral"
              :disabled="node.public_managed"
              :loading="busy === 'public'"
              size="xs"
              variant="soft"
              @click="onTogglePublic"
            >
              {{ node.is_public ? "Make private" : "Make public" }}
            </UButton>
          </UTooltip>
          <MuteButton
            :label="node.label"
            :muted-until="node.muted_until"
            :now="snap.now"
            :target-id="node.id"
            target-type="node"
            variant="soft"
          />

          <ConfirmPopover
            confirm-color="primary"
            confirm-label="Rotate"
            label="Rotate token"
            :loading="busy === 'rotate'"
            variant="soft"
            @confirm="onRotateToken"
          >
            Rotate token for
            <strong>{{ node.id }}</strong>
            ? The current token will stop working.
          </ConfirmPopover>

          <ConfirmPopover
            color="error"
            label="Delete"
            :loading="busy === 'delete'"
            variant="soft"
            @confirm="onDelete"
          >
            Delete
            <strong>{{ node.id }}</strong>
            and its history?
          </ConfirmPopover>
        </div>
      </div>
    </div>

    <section
      v-if="node.system || disk"
      class="grid grid-cols-2 gap-x-8 gap-y-4 border-y border-default py-5 sm:grid-cols-4"
    >
      <div v-if="node.system?.cpu_pct !== undefined" class="space-y-1">
        <div class="text-xs text-muted">CPU</div>
        <div class="text-2xl font-semibold tracking-tight tabular-nums">
          {{ node.system.cpu_pct.toFixed(1) }}%
        </div>
        <div
          v-if="node.system.load_1m !== undefined"
          class="font-mono text-xs text-dimmed tabular-nums"
        >
          Load {{ node.system.load_1m.toFixed(2) }}
        </div>
      </div>

      <div v-if="memPct !== null && node.system" class="space-y-1">
        <div class="text-xs text-muted">Memory</div>
        <div class="text-2xl font-semibold tracking-tight tabular-nums">
          {{ Math.round(memPct) }}%
        </div>
        <div class="font-mono text-xs text-dimmed tabular-nums">
          {{
            formatUsage(
              node.system.mem_used_bytes!,
              node.system.mem_total_bytes!,
            )
          }}
        </div>
        <div
          v-if="swapUsage"
          class="font-mono text-[11px] text-dimmed tabular-nums"
        >
          Swap {{ swapUsage }}
        </div>
      </div>

      <div v-if="disk" class="space-y-1">
        <UDropdownMenu v-if="node.mounts.length > 1" :items="diskMenuItems">
          <button
            class="inline-flex cursor-pointer items-center gap-1 text-xs text-muted transition-colors hover:text-default"
            :disabled="busy === 'disk'"
            type="button"
          >
            <span>Disk ({{ disk.is_sum ? "Total" : disk.label }})</span>
            <UIcon class="size-3 text-dimmed" name="i-lucide-chevron-down" />
          </button>
        </UDropdownMenu>
        <div v-else class="text-xs text-muted">Disk ({{ disk.label }})</div>
        <div
          class="text-2xl font-semibold tracking-tight tabular-nums"
          :class="statusTextClass(disk.status, '')"
        >
          {{ disk.pct !== null ? `${Math.round(disk.pct)}%` : "Error" }}
        </div>
        <div class="font-mono text-xs text-dimmed tabular-nums">
          {{
            disk.pct !== null
              ? formatUsage(disk.used_bytes, disk.total_bytes)
              : (disk.error ?? "Unavailable")
          }}
        </div>
      </div>

      <div
        v-if="
          (node.rx_bps !== null && node.tx_bps !== null) || hasMonthlyTraffic
        "
        class="space-y-1"
      >
        <UPopover v-if="hasMonthlyTraffic" v-model:open="trafficPopoverOpen">
          <button
            class="inline-flex cursor-pointer items-center gap-1 text-xs text-muted transition-colors hover:text-default"
            :disabled="busy === 'traffic-reset'"
            type="button"
          >
            <span>Network (Day {{ node.traffic_reset_day ?? 1 }})</span>
            <UIcon class="size-3 text-dimmed" name="i-lucide-chevron-down" />
          </button>
          <template #content>
            <form class="w-56 space-y-2.5 p-3" @submit.prevent="onSaveResetDay">
              <div class="text-xs font-medium text-default">
                Monthly reset day (UTC)
              </div>
              <div class="flex items-center gap-1.5">
                <UInput
                  v-model.number="resetDayDraft"
                  aria-label="Monthly traffic reset day"
                  class="flex-1"
                  max="31"
                  min="1"
                  size="xs"
                  type="number"
                />
                <UButton
                  color="primary"
                  :loading="busy === 'traffic-reset'"
                  size="xs"
                  type="submit"
                >
                  Save
                </UButton>
              </div>
            </form>
          </template>
        </UPopover>
        <div v-else class="text-xs text-muted">Network</div>

        <div
          v-if="node.rx_bps !== null && node.tx_bps !== null"
          class="space-y-0.5 pt-0.5 font-mono tabular-nums"
        >
          <div class="text-sm font-semibold text-blue-600 dark:text-blue-400">
            ↓ {{ formatBps(node.rx_bps) }}
          </div>
          <div
            class="text-sm font-semibold text-violet-600 dark:text-violet-400"
          >
            ↑ {{ formatBps(node.tx_bps) }}
          </div>
        </div>
        <div
          v-if="hasMonthlyTraffic"
          class="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-dimmed tabular-nums"
        >
          <span>Month</span>
          <span class="whitespace-nowrap">
            ↓ {{ formatBytes(node.month_rx_bytes!) }}
          </span>
          <span class="whitespace-nowrap">
            ↑ {{ formatBytes(node.month_tx_bytes!) }}
          </span>
        </div>
      </div>
    </section>

    <NodeChartsGrid
      v-model:window-secs="windowSecs"
      :history="activeHistory"
      :loading-window
      :node
      :probe-charts
    />

    <NodeTelemetryPanel :node :scalar-series />
  </div>
</template>
