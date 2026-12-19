import { Schema } from "effect";

export const VitestReport = Schema.fromJsonString(
  Schema.Struct({
    reporter: Schema.Literal("StrictReporter"),
    success: Schema.Boolean,
    numPassedTests: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    numTotalTests: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  })
);
