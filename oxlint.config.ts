import rules from "@rc312/oxlint-rules";
import effectRules from "@rc312/oxlint-rules/configs/effect";
import starterRules from "@rc312/oxlint-rules/configs/effect-starter";
import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

export default defineConfig({
  env: core.env,
  extends: [core, rules, effectRules, starterRules],
  ignorePatterns: [...core.ignorePatterns, ".agents/**"],
});
