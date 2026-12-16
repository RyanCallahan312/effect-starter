import { Schema } from "effect";

export const VitestReport = Schema.fromJsonString(
  Schema.Struct({
    reporter: Schema.Literal("StrictReporter"),
    success: Schema.Boolean,
    numPassedTests: Schema.Int,
    numTotalTests: Schema.Int,
  })
);
