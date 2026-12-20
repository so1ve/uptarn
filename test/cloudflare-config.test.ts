import { describe, expect, it } from "vitest";

import {
  LOCAL_D1_DATABASE_ID,
  buildUptarnConfig,
} from "../cloudflare.config.ts";

describe("cloudflare.config.ts", () => {
  it("builds default Uptarn Worker config with LiveHub SQLite Durable Object", () => {
    const { worker } = buildUptarnConfig({});

    expect(worker.name).toBe("uptarn");
    expect(worker.entrypoint).toBe("src/cloudflare.ts");
    expect(worker.domains).toBeUndefined();
    expect(worker.triggers).toEqual([
      expect.objectContaining({ schedule: "* * * * *" }),
    ]);
    expect(worker.assets).toEqual({
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*", "/ping/*", "/healthz"],
    });
    expect(worker.exports.LiveHub).toEqual(
      expect.objectContaining({ storage: "sqlite" }),
    );
    expect(worker.env.DB).toEqual(expect.objectContaining({ name: "uptarn" }));
    expect(worker.env.LIVE_HUB).toEqual(
      expect.objectContaining({
        worker: "uptarn",
        exportName: "LiveHub",
      }),
    );
    expect(worker.env.PUBLIC_BASE_URL).toBeUndefined();
  });

  it("uses deterministic local D1 database ID in development mode", () => {
    const { worker } = buildUptarnConfig(
      { UPTARN_D1_DATABASE_ID: "prod-uuid" },
      "development",
    );

    expect(worker.env.DB).toEqual(
      expect.objectContaining({
        name: "uptarn",
        id: LOCAL_D1_DATABASE_ID,
      }),
    );
  });

  it("applies UPTARN_* environment overrides and binds LiveHub to overridden worker name", () => {
    const { worker } = buildUptarnConfig({
      UPTARN_WORKER_NAME: "my-uptarn",
      UPTARN_D1_DATABASE_NAME: "custom-uptarn-db",
      UPTARN_D1_DATABASE_ID: "db-uuid-456",
      UPTARN_CUSTOM_DOMAIN: "https://status.example.com/",
    });

    expect(worker.name).toBe("my-uptarn");
    expect(worker.domains).toEqual(["status.example.com"]);
    expect(worker.env.DB).toEqual(
      expect.objectContaining({
        name: "custom-uptarn-db",
        id: "db-uuid-456",
      }),
    );
    expect(worker.env.LIVE_HUB).toEqual(
      expect.objectContaining({
        worker: "my-uptarn",
        exportName: "LiveHub",
      }),
    );
    expect(worker.env.PUBLIC_BASE_URL).toEqual(
      expect.objectContaining({ value: "https://status.example.com" }),
    );
  });

  it("prefers explicit UPTARN_PUBLIC_BASE_URL over derived domain URL", () => {
    const { worker } = buildUptarnConfig({
      UPTARN_CUSTOM_DOMAIN: "status.example.com",
      UPTARN_PUBLIC_BASE_URL: "https://monitor.example.com/",
    });

    expect(worker.env.PUBLIC_BASE_URL).toEqual(
      expect.objectContaining({ value: "https://monitor.example.com" }),
    );
  });
});
