import { Effect, Schema } from "effect";
import { format } from "oxfmt";
import options from "ultracite/oxfmt";

export class FormatError extends Schema.TaggedError<
  FormatError,
  { readonly brand: unique symbol }
>()("FormatError", { message: Schema.String }) {}

export const formatJson = Effect.fn("Tooling.formatJson")(function* formatJson(
  file: string,
  value: Schema.Json
) {
  const text = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(
    value
  );

  const result = yield* Effect.tryPromise({
    try: format.bind(undefined, file, text, options),
    catch: (cause) =>
      FormatError.make({ message: `Cannot format ${file}: ${String(cause)}` }),
  });

  if (result.errors.length > 0) {
    return yield* FormatError.make({ message: `Cannot format ${file}` });
  }

  return result.code;
});
