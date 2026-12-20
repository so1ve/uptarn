import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { parseEnv } from "node:util";

import type { CloudflareConfig } from "cf/config";
import { bindings, defineConfig, exports, triggers } from "cf/config";

export interface UptarnDeployEnv {
  UPTARN_WORKER_NAME?: string;
  UPTARN_D1_DATABASE_NAME?: string;
  UPTARN_D1_DATABASE_ID?: string;
  UPTARN_CUSTOM_DOMAIN?: string;
  UPTARN_PUBLIC_BASE_URL?: string;
}

export const LOCAL_D1_DATABASE_ID = "00000000-0000-4000-8000-000000000002";

const normalizeDomain = (raw: string): string =>
  raw
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "")
    .replace(/\/.*$/, "");

function readLocalEnvFiles(dir: string): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {};
  for (const filename of [".env", ".env.local"]) {
    const filePath = path.join(dir, filename);
    if (!fs.existsSync(filePath)) {
      continue;
    }
    Object.assign(merged, parseEnv(fs.readFileSync(filePath, "utf8")));
  }

  return merged;
}

export function buildUptarnConfig(env: UptarnDeployEnv, mode?: string) {
  const workerName = env.UPTARN_WORKER_NAME?.trim() || "uptarn";
  const databaseName = env.UPTARN_D1_DATABASE_NAME?.trim() || "uptarn";
  const databaseId =
    mode === "development"
      ? LOCAL_D1_DATABASE_ID
      : env.UPTARN_D1_DATABASE_ID?.trim();
  const domains = (env.UPTARN_CUSTOM_DOMAIN ?? "")
    .split(",")
    .map(normalizeDomain)
    .filter(Boolean);
  const publicBaseUrl =
    env.UPTARN_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "") ||
    (domains.length > 0 ? `https://${domains[0]}` : undefined);

  return {
    worker: {
      name: workerName,
      entrypoint: "src/cloudflare.ts",
      compatibilityDate: "2026-11-22",
      compatibilityFlags: ["nodejs_compat"],
      ...(domains.length > 0 ? { domains } : {}),
      observability: {
        enabled: true,
        logs: {
          enabled: true,
          headSamplingRate: 1,
        },
        traces: {
          enabled: true,
          headSamplingRate: 0.05,
        },
      },
      triggers: [triggers.scheduled({ schedule: "* * * * *" })],
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: ["/api/*", "/ping/*", "/healthz"],
      },
      exports: {
        LiveHub: exports.durableObject({ storage: "sqlite" }),
      },
      env: {
        DB: bindings.d1(
          databaseId
            ? { name: databaseName, id: databaseId }
            : { name: databaseName },
        ),
        LIVE_HUB: bindings.durableObject({
          worker: workerName,
          exportName: "LiveHub",
        }),
        ...(publicBaseUrl
          ? { PUBLIC_BASE_URL: bindings.text(publicBaseUrl) }
          : {}),
      },
    },
  } satisfies CloudflareConfig;
}

export default defineConfig((ctx) => {
  const env: UptarnDeployEnv =
    ctx.mode === "test"
      ? process.env
      : { ...readLocalEnvFiles(import.meta.dirname), ...process.env };

  return buildUptarnConfig(env, ctx.mode);
});
