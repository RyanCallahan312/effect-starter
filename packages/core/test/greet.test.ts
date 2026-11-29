import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { greet } from "../src/index.ts";

it.effect("greets the supplied name", () =>
  Effect.gen(function* greetsByName() {
    const message = yield* greet("Ada");
    expect(message).toBe("Hello, Ada!");
  })
);
