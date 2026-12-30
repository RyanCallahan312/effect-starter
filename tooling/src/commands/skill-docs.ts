import { Console, Effect, Runtime, Schema } from "effect";
import { ChildProcess } from "effect/process";

import { childOutput } from "#runtime/child-output";

class SkillCheckFailed extends Schema.TaggedError<
  SkillCheckFailed,
  { readonly brand: unique symbol }
>()("SkillCheckFailed", { file: Schema.String, code: Schema.Int }) {
  override readonly [Runtime.errorExitCode] = 1;
  override readonly [Runtime.errorReported] = false;
}

export const checkSkillDocs = Effect.fn("Tooling.checkSkillDocs")(
  function* checkSkillDocs() {
    const results = yield* Effect.forEach(
      [
        ["check-links.ts", "effect-ts"],
        ["check-links.ts", "testing"],
        ["verify-apis.ts", "effect-ts"],
        ["verify-apis.ts", "testing"],
      ] as const,
      ([file, skill]) =>
        childOutput(
          ChildProcess.make(
            process.execPath,
            [`.agents/skills/effect-ts/scripts/${file}`],
            {
              env: {
                EFFECT_SKILL_ROOT: `.agents/skills/${skill}`,
              },
              extendEnv: true,
              stdin: "ignore",
            }
          )
        ).pipe(Effect.map((result) => ({ file, skill, result }))),
      { concurrency: 4 }
    );

    let failure: SkillCheckFailed | undefined;

    for (const { file, skill, result } of results) {
      if (result.stdout.length > 0) {
        yield* Console.log(skill, result.stdout.trimEnd());
      }

      if (result.code !== 0 || result.stderr.length > 0) {
        const stderr = result.stderr.trimEnd();

        yield* Console.error([skill, file, stderr].filter(Boolean).join(" "));

        failure ??= SkillCheckFailed.make({ file, code: result.code });
      }
    }

    yield* failure ?? Effect.void;
  }
);
