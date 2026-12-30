import rules from "@rc312/oxlint-rules";
import starterRules from "@rc312/oxlint-rules/configs/effect-starter";
import effectStrict from "@rc312/oxlint-rules/configs/effect-strict";
import effectTests from "@rc312/oxlint-rules/configs/effect-tests";
import strictRules from "@rc312/oxlint-rules/configs/strict";
import { defineConfig } from "oxlint";
import type { OxlintConfig, OxlintOverride } from "oxlint";
import core from "ultracite/oxlint/core";

import { projectIgnores } from "./tooling/src/ignores.ts";
import {
  discoverWorkspaces,
  workspacePatterns,
} from "./tooling/src/workspace-discovery.ts";
import { pluginPath, workspaceRoot } from "./tooling/workspace-files.ts";

// Why: Bun installs packages through directory junctions on Windows. Resolve
// each plugin with the same loader as its preset before passing it to Oxlint.
const resolvePlugins = <T extends Pick<typeof rules, "jsPlugins">>(
  preset: T
) => ({
  ...preset,
  jsPlugins: preset.jsPlugins.map((plugin) => ({
    ...plugin,
    specifier: pluginPath(plugin.specifier),
  })),
});

// Why: The preset distinguishes product source from repository scripts. Its
// legacy tooling glob predates the private workspace and its src/ directory.
const workspaceStrict = {
  ...effectStrict,
  extends: effectStrict.extends.map(resolvePlugins),
  overrides: effectStrict.overrides.map((override: OxlintOverride) => {
    const inherited = override.excludeFiles ?? [];
    const excludeFiles = [...inherited];

    if (override.files.some((pattern) => pattern.startsWith("**/src/"))) {
      excludeFiles.push("tooling/**");
    }

    return {
      ...override,
      files: override.files.map((pattern) =>
        pattern.replace("**/tools/", "tooling/")
      ),
      excludeFiles,
    };
  }),
};

const packagePatterns = workspacePatterns(workspaceRoot).filter(
  (dir) => dir !== "tooling"
);

const sourceRoots = discoverWorkspaces(workspaceRoot).flatMap(
  ({ sourceRoots: roots }) => roots
);

const extensions = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
const packageFiles = packagePatterns.map((dir) => `${dir}/**/*.${extensions}`);

const testFiles = [
  ...packageFiles,
  `tooling/test/**/*.${extensions}`,
  `turbo/generators/**/*.test.${extensions}`,
  `.agents/skills/**/*.test.${extensions}`,
];

const sourceFiles = packagePatterns.map(
  (dir) => `${dir}/src/**/*.${extensions}`
);

const sourceOverrides = sourceRoots.map((rootDir): OxlintOverride => ({
  files: [`${rootDir}/**/*.{ts,tsx,mts,cts}`],
  rules: { "strict/prefer-source-imports": ["error", { rootDir }] },
}));

const restrictedTestImports = ["bun:test", "node:module", "module"];

const unstableEffectImports = ["effect/unstable/*", "effect/unstable/**"];

const vitestConfigs = [
  "vitest*.config",
  "vitest*.config.*",
  "**/vitest*.config",
  "**/vitest*.config.*",
];

const effectTestKinds = ["effect", "live", "scoped", "scopedLive"] as const;

const effectTestModifiers = [
  "prop",
  "fails",
  "concurrent",
  "sequential",
  "each",
] as const;

const effectTestBlockFunctions = [
  ...effectTestKinds,
  ...effectTestKinds.flatMap((kind) =>
    effectTestModifiers.map((modifier) => `${kind}.${modifier}`)
  ),
  ...["it", "test"].flatMap((runner) => [
    `${runner}.prop`,
    ...effectTestKinds.flatMap((kind) => [
      `${runner}.${kind}`,
      ...effectTestModifiers.map((modifier) => `${runner}.${kind}.${modifier}`),
      `${runner}.${kind}.concurrent.prop`,
      `${runner}.${kind}.sequential.prop`,
      `${runner}.${kind}.fails.prop`,
    ]),
  ]),
];

const packageExclusions = [
  ...packagePatterns.map((dir) => `${dir}/src/**`),
  "packages/testing/support/**",
  "packages/infra/cli.ts",
  "packages/infra/alchemy.run.ts",
  ...packagePatterns.map((dir) => `${dir}/vitest*.config.{ts,mts,mjs,js}`),
];

// Why: Generator fixture harnesses in turbo/generators/test/ are plain async
// helpers rather than Effect tests; scope the preset's test overrides to the
// repository's exclusions.
const workspaceTests: OxlintConfig = {
  ...resolvePlugins(effectTests),
  overrides: effectTests.overrides.map((override): OxlintOverride => {
    const inherited = override.excludeFiles ?? [];

    const overrideRules: NonNullable<OxlintOverride["rules"]> =
      Object.fromEntries(
        Object.entries(override.rules).filter(
          ([, value]) => value !== undefined
        )
      );

    const next: OxlintOverride = {
      files: override.files,
      excludeFiles: [
        ...inherited,
        ...packageExclusions,
        "turbo/generators/test/**",
      ],
      rules: overrideRules,
    };

    if (override.plugins !== undefined) {
      next.plugins = override.plugins;
      next.rules = {
        ...overrideRules,
        "vitest/valid-expect": ["error", { maxArgs: 2 }],
        "vitest/no-standalone-expect": [
          "error",
          { additionalTestBlockFunctions: effectTestBlockFunctions },
        ],
      };
    }

    return next;
  }),
};

export default defineConfig({
  env: core.env,
  extends: [
    core,
    resolvePlugins(rules),
    resolvePlugins(strictRules),
    workspaceStrict,
    workspaceTests,
    resolvePlugins(starterRules),
  ],
  ignorePatterns: [...core.ignorePatterns, ...projectIgnores],
  options: {
    typeAware: true,
    denyWarnings: true,
    reportUnusedDisableDirectives: "error",
  },
  overrides: [
    {
      files: testFiles,
      excludeFiles: packageExclusions,
      plugins: [...core.plugins, "vitest"],
      rules: {
        "vitest/no-focused-tests": "error",
        "vitest/no-disabled-tests": "error",
        "vitest/valid-expect": ["error", { maxArgs: 2 }],
        "vitest/no-standalone-expect": [
          "error",
          { additionalTestBlockFunctions: effectTestBlockFunctions },
        ],
        "strict/no-manual-test-process-control": "error",
        "strict/no-absolute-paths-in-tests": "error",
        "no-restricted-imports": [
          "error",
          {
            paths: restrictedTestImports,
            patterns: [...vitestConfigs, ...unstableEffectImports],
          },
        ],
        "strict/no-restricted-dynamic-import": "error",
        "strict/no-bun-env": "error",
        "strict/no-vitest-patching": "error",
        "strict/no-flaky-test": "error",
      },
    },
    {
      files: testFiles,
      excludeFiles: [...packageExclusions, "**/*.oracle.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: restrictedTestImports,
            patterns: [
              ...vitestConfigs,
              ...unstableEffectImports,
              "*.oracle",
              "*.oracle.*",
              "**/*.oracle",
              "**/*.oracle.*",
            ],
          },
        ],
        "strict/no-manual-runner": "error",
        "strict/no-redundant-scope": "error",
        "strict/require-property-seed": "error",
      },
    },
    {
      files: sourceFiles,
      rules: {
        "strict/no-restricted-dynamic-import": "error",
      },
    },
    {
      files: ["**/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
      rules: {
        "strict/no-bun-env": "error",
        "no-console": "error",
        "node/no-process-env": "error",
        "strict/no-node-builtins": "error",
      },
    },
    {
      files: ["**/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
      excludeFiles: ["tooling/src/plugins/vitest-reporter.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              ...unstableEffectImports,
              "@*/testing",
              "@*/testing/*",
              "vitest",
              "vitest/*",
              "@effect/vitest",
              "@effect/vitest/*",
              "bun:test",
              "@tanstack/oracles",
              "@tanstack/oracles/*",
              "fast-check",
              "fast-check/*",
            ],
          },
        ],
      },
    },
    {
      files: ["packages/testing/support/**/*.{ts,tsx,mts,cts}"],
      rules: {
        "strict/no-raw-time": "error",
      },
    },
    ...sourceOverrides,
  ],
  rules: {
    "no-sequences": ["error", { allowInParentheses: false }],
    "no-restricted-globals": ["error", "global"],
    "typescript/ban-ts-comment": [
      "error",
      {
        "ts-expect-error": true,
        "ts-ignore": true,
        "ts-nocheck": true,
        "ts-check": false,
      },
    ],
    "anti-slop/max-ternary-depth": "error",
    "anti-slop/no-conditional-spread": "error",
    "anti-slop/no-dev-env-branch": "error",
    "anti-slop/no-instanceof": "error",
    "anti-slop-effect/no-service-parameters": "error",
    "anti-slop-effect/require-operation-span": "error",
    "anti-slop-effect/require-service-make-layer": "error",
    "anti-slop-effect/stream-large-files": "error",
    "strict/no-incidental-facade": [
      "error",
      {
        allowedFacades: [
          "packages/testing/support/index.ts",
          ...packagePatterns.map((dir) => `${dir}/src/index.ts`),
        ],
      },
    ],
  },
});
