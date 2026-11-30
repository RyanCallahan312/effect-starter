import { RuleTester } from "oxlint/plugins-dev";

import { noGlobalThisOrDeclareModuleRule } from "./effect-starter.ts";

const tester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

const globalThisError = { messageId: "globalThis" };
const declareModuleError = { messageId: "declareModule" };

tester.run(
  "effect-starter/no-global-this-or-declare-module",
  noGlobalThisOrDeclareModuleRule,
  {
    invalid: [
      {
        code: "export const root = globalThis;",
        errors: [globalThisError],
        filename: "source.js",
      },
      { code: "globalThis.fetch(url);", errors: [globalThisError] },
      {
        code: "export type Root = typeof globalThis;",
        errors: [globalThisError],
      },
      {
        code: "export const roots = { globalThis };",
        errors: [globalThisError],
      },
      {
        code: 'declare module "example";',
        errors: [declareModuleError],
        filename: "types.d.ts",
      },
      {
        code: "declare module Legacy { export const value: number; }",
        errors: [declareModuleError],
      },
      {
        code: 'export {}; declare /* augmentation */ module "example" { interface Options {} }',
        errors: [declareModuleError],
      },
      {
        code: 'export {}; module "example" { interface Options {} }',
        errors: [declareModuleError],
        filename: "types.d.ts",
      },
    ],
    valid: [
      "function read(globalThis: { value: number }) { return globalThis.value; }",
      "const { globalThis } = source; consume(globalThis);",
      'export const value = source.globalThis ?? source["globalThis"];',
      'export const text = "declare module";',
      "declare namespace Legacy { export const value: number; }",
      "module Legacy { export const value = 1; }",
      "export {}; declare global { interface AppConfig { port: number; } }",
    ],
  }
);
