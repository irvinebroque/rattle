import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "rattle-wasm-echo",
    entrypoint,
    exports: {
      Room: exports.durableObject({ storage: "sqlite" }),
      RattleVolume: exports.durableObject({ storage: "sqlite" }),
      Editions: exports.durableObject({ storage: "sqlite" }),
      RayTracer: exports.worker(),
      Greeting: exports.worker(),
    },
    compatibilityDate: "2026-12-18",
    compatibilityFlags: ["nodejs_compat"],
    env: { FRAME_ORIGIN: bindings.text(process.env.RATTLE_FRAME_ORIGIN ?? "") },
    observability: {
      enabled: true,
      headSamplingRate: 1,
      redactQueryString: true,
    },
  },
});
