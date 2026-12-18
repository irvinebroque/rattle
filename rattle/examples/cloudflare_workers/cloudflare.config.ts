import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "rattle-wasm-echo",
    entrypoint: "src/index.ts",
    compatibilityDate: "2026-12-18",
    observability: {
      enabled: true,
      headSamplingRate: 1,
      redactQueryString: true,
    },
  },
});
