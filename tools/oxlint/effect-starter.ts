import { definePlugin, defineRule } from "@oxlint/plugins";

export const noGlobalThisOrDeclareModuleRule = defineRule({
  createOnce(context) {
    return {
      Identifier(node) {
        if (node.name !== "globalThis") {
          return;
        }

        const { sourceCode } = context;
        const unresolved = sourceCode.scopeManager.globalScope?.through;

        if (
          sourceCode.isGlobalReference(node) ||
          unresolved?.some(({ identifier }) => identifier === node)
        ) {
          context.report({ messageId: "globalThis", node });
        }
      },
      TSModuleDeclaration(node) {
        if (
          node.kind === "module" &&
          (node.declare || node.id.type === "Literal")
        ) {
          context.report({ messageId: "declareModule", node });
        }
      },
    };
  },
  meta: {
    docs: {
      description:
        "Disallow references to `globalThis` and TypeScript ambient module declarations.",
    },
    messages: {
      declareModule:
        "Avoid ambient module declarations. Use typed imports and exports.",
      globalThis:
        "Avoid `globalThis`. Import or pass in the dependency explicitly.",
    },
    type: "problem",
  },
});

export default definePlugin({
  meta: { name: "effect-starter" },
  rules: {
    "no-global-this-or-declare-module": noGlobalThisOrDeclareModuleRule,
  },
});
