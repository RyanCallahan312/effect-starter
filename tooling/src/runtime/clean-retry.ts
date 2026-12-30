import { Duration, Effect, Redacted, Schedule, Schema } from "effect";

export class CleanupFailure extends Schema.TaggedError<
  CleanupFailure,
  { readonly brand: unique symbol }
>()("CleanupFailure", { cause: Schema.Redacted(Schema.Unknown) }) {}

const TemporaryCode = Schema.Literals([
  "EBUSY",
  "EACCES",
  "EPERM",
  "ENOTEMPTY",
  "EMFILE",
  "ENFILE",
]);

const HasTemporaryCode = Schema.is(
  Schema.Struct({
    code: TemporaryCode,
  })
);

const HasCause = Schema.is(
  Schema.Struct({
    cause: Schema.Unknown,
  })
);

const HasTemporaryPlatformReason = Schema.is(
  Schema.Struct({
    reason: Schema.Struct({
      _tag: Schema.Literals(["Busy", "PermissionDenied"]),
    }),
  })
);

const HasPlatformReasonCause = Schema.is(
  Schema.Struct({
    reason: Schema.Struct({
      cause: Schema.Unknown,
    }),
  })
);

export const isTemporaryCleanupError = (
  error: Redacted.Redacted<unknown>
): boolean => {
  const value = Redacted.value(error);

  if (HasTemporaryCode(value) || HasTemporaryPlatformReason(value)) {
    return true;
  }

  if (
    HasPlatformReasonCause(value) &&
    isTemporaryCleanupError(Redacted.make(value.reason.cause))
  ) {
    return true;
  }

  if (
    HasCause(value) &&
    value.cause !== value &&
    isTemporaryCleanupError(Redacted.make(value.cause))
  ) {
    return true;
  }

  return false;
};

const cleanupSchedule = Schedule.recurs(5).pipe(
  Schedule.modifyDelay(({ attempt }) =>
    Effect.succeed(Duration.millis((attempt + 1) * 30))
  )
);

// Why: Bun 1.5 on Windows can return EBUSY on the first attempt despite maxRetries.
export const retryCleanup = Effect.fn("Build.retryCleanup")(
  function* retryCleanup<E>(
    first: Redacted.Redacted<unknown>,
    remove: () => Effect.Effect<void, E>
  ) {
    if (!isTemporaryCleanupError(first)) {
      return yield* CleanupFailure.make({ cause: first });
    }

    yield* Effect.sleep(Duration.millis(30));

    return yield* remove().pipe(
      Effect.mapError((error) =>
        CleanupFailure.make({ cause: Redacted.make(error) })
      ),
      Effect.retry({
        schedule: cleanupSchedule,
        while: (failure) => isTemporaryCleanupError(failure.cause),
      })
    );
  }
);
