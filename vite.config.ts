import process from "node:process";

import { cloudflare } from "@cloudflare/vite-plugin";
import ui from "@nuxt/ui/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

const useCloudflare =
  process.env.VITE_DEMO !== "true" && process.env.VITE_TARGET !== "web";

export default defineConfig({
  base: process.env.VITE_BASE ?? "/",
  publicDir: "web/public",
  plugins: [
    vue(),
    ui({
      autoImport: { dts: "web/auto-imports.d.ts" },
      components: {
        dirs: ["web/src/components"],
        dts: "web/components.d.ts",
      },
      icon: { clientBundle: { scan: true } },
      ui: {
        colors: {
          primary: "blue",
          neutral: "zinc",
        },
      },
    }),
    ...(useCloudflare ? [cloudflare()] : []),
  ],
  build: {
    ...(useCloudflare ? {} : { outDir: "web/dist" }),
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "echarts",
              test: /node_modules\/(echarts|zrender)/,
            },
          ],
        },
      },
    },
  },
  ...(useCloudflare
    ? {}
    : {
        server: {
          proxy: {
            "/api": "http://127.0.0.1:8787",
            "/healthz": "http://127.0.0.1:8787",
          },
        },
      }),
});
