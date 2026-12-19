import { defineConfig, exports } from "cf/config";
import * as production from "./worker.ts" with { type: "cf-worker" };
import * as test from "./fixture.ts" with { type: "cf-worker" };

const testing = process.env.RATTLE_TEST === "1";

export default defineConfig({
  worker: {
    name: "rattle-server",
    entrypoint: testing ? test : production,
    exports: {
      Room: exports.durableObject({ storage: "sqlite" }),
    },
    compatibilityDate: "2026-12-18",
    compatibilityFlags: ["nodejs_compat"],
  },
});
