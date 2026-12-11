# Data boundaries

Contents: [Atomic file publication](#publish-a-file-atomically) · [Storage and public schemas](#derive-database-and-public-schemas) · [Shared configuration](#share-validated-configuration) · [HTTP errors](#give-a-repeated-failure-one-http-representation)

## Publish a file atomically

Use this when concurrent readers must see a complete file, or when concurrent
creators must agree which one won. Put staging on the destination filesystem.
For create-only writes, reject code that checks existence before writing or
falls back to overwriting after a link error. For replacement, check whether
the caller permits the last writer to win. A rename cannot enforce a version
precondition. Use a lock or a version-checked store if losing an update is
unacceptable.

```ts test unstable=effect/FileSystem#FileSystem,effect/Path#Path,@effect/platform-node/NodeServices#layer
import * as NodeServices from "@effect/platform-node/NodeServices"
import { it } from "@effect/vitest"
import { Effect, FileSystem, Path } from "effect"
import { expect } from "vitest"

export const publishText = Effect.fn("Files.publishText")(function* (
  target: string,
  contents: string,
  mode: "create" | "replace"
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const staged = yield* fs.makeTempFileScoped({
    directory: path.dirname(target),
    prefix: ".publish-"
  })
  yield* fs.writeFileString(staged, contents)

  if (mode === "create") {
    return yield* fs.link(staged, target)
  }
  const previous = yield* fs.stat(target)
  yield* fs.chmod(staged, previous.mode)
  yield* fs.rename(staged, target)
}, Effect.scoped)

it.effect("publishes exactly one creator's bytes and clears staging", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* fs.makeTempDirectoryScoped()
    const target = path.join(dir, "result.txt")
    const winners = yield* Effect.forEach(["first", "second"], (body) =>
      publishText(target, body, "create").pipe(
        Effect.as(body),
        Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(null))
      ), { concurrency: 2 })
    expect(winners.filter((winner) => winner !== null)).toEqual([yield* fs.readFileString(target)])
    yield* publishText(target, "replacement", "replace")
    expect(yield* fs.readFileString(target)).toBe("replacement")
    expect(yield* fs.readDirectory(dir)).toEqual(["result.txt"])
  }).pipe(Effect.provide(NodeServices.layer)))
```

Hard linking publishes under a new name and fails with `AlreadyExists` when
another writer wins. Preserve that distinction for callers. The replacement
branch assumes an existing target and preserves its mode bits. Verify that the
target filesystem supports hard links or atomic replacement as appropriate.
The scope removes staging on success, failure or interruption. Power-loss
durability needs separate synchronization guarantees.
For cancellation-sensitive writers, gate the operation before publication,
interrupt it, and assert that the previous contents survive and staging is gone.

## Derive database and public schemas

Use field variants when several representations of one record share validation
but have different field visibility. Keep private fields on an explicit list of
allowed variants so a new public variant cannot include them by default. These
schemas describe storage and wire shapes; keep the branded domain model in its
owning slice.

```ts test unstable=effect/schema/VariantSchema#make
import { it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { VariantSchema } from "effect/schema"
import { expect } from "vitest"

const views = VariantSchema.make({
  variants: ["row", "insert", "public"],
  defaultVariant: "row"
})
const user = views.Struct({
  id: Schema.String.pipe(views.FieldOnly(["row", "public"])),
  name: Schema.NonEmptyString,
  passwordHash: Schema.String.pipe(views.FieldOnly(["row", "insert"]))
})

export const UserRow = views.extract(user, "row")
export const UserInsert = views.extract(user, "insert")
export const PublicUser = views.extract(user, "public")
export const toPublicPayload = (row: typeof UserRow.Type) =>
  Schema.encodeEffect(PublicUser)(row)

it.effect("publishes only public fields from an actual stored row", () =>
  Effect.gen(function* () {
    const row = { id: "u1", name: "Ada", passwordHash: "private-fixture" }
    const payload = yield* toPublicPayload(row)
    expect(JSON.parse(JSON.stringify(payload))).toEqual({ id: "u1", name: "Ada" })
  }))
```

Send the encoded result. A TypeScript annotation on the original row leaves its
password hash present at runtime. Check the serialized keys, including absence
of private fields. A public schema that is never used by the response writer
cannot protect that response. A new private field needs an explicit set of
allowed variants. For an insert contract that rejects server-generated IDs,
set `onExcessProperty` to `"error"` when decoding the input. Effect 4.1.7
marks `VariantSchema` unstable. Verify its API on upgrades.

## Share validated configuration

Use a common recipe when packages, deployment scripts and runtime code agree
on some settings while each package owns its own credentials.

```ts test
import { it } from "@effect/vitest"
import { Config, ConfigProvider, Context, Effect, Layer, Redacted, Schema } from "effect"
import { expect } from "vitest"

const shared = {
  stage: Config.Literals(["dev", "production"], "STAGE"),
  telemetryEndpoint: Config.URL("OTEL_ENDPOINT")
}
export const sharedSettings = Config.all(shared)
const make = Config.all({
  ...shared,
  apiKey: Config.schema(Schema.Redacted(Schema.NonEmptyString), "PAYMENT_API_KEY")
})

export class PaymentSettings extends Context.Service<PaymentSettings, Effect.Success<typeof make>>()(
  "app/payments/PaymentSettings"
) {
  static readonly layer = Layer.effect(PaymentSettings, make)
}

it.effect("validates service-specific configuration before startup", () =>
  Effect.gen(function* () {
    const env = { STAGE: "dev", OTEL_ENDPOINT: "https://telemetry.example.test" }
    const using = (values: Record<string, string>) => Effect.provideService(
      ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(values)
    )
    const boot = Effect.provide(PaymentSettings, PaymentSettings.layer)
    expect((yield* sharedSettings.pipe(using(env))).stage).toBe("dev")
    expect(yield* Effect.isFailure(boot.pipe(using(env)))).toBe(true)
    const configured = { ...env, PAYMENT_API_KEY: "private-fixture" }
    for (const invalid of [
      { ...configured, STAGE: "typo" },
      { ...configured, OTEL_ENDPOINT: "malformed" },
      { ...configured, PAYMENT_API_KEY: "" }
    ]) {
      expect(yield* Effect.isFailure(boot.pipe(using(invalid)))).toBe(true)
    }
    const settings = yield* boot.pipe(using(configured))
    expect(Redacted.isRedacted(settings.apiKey)).toBe(true)
    expect(JSON.stringify(settings)).not.toContain(configured.PAYMENT_API_KEY)
  }))
```

Resolve the package recipe at startup or against a deployment-specific
`ConfigProvider`. Unrelated services can consume the shared recipe without
requesting the payment key. An invalid stage, URL or required credential must
fail startup for its owner. A broad fallback can conceal malformed values.
Keep credentials redacted until the adapter uses them.

## Give a repeated failure one HTTP representation

Use this when a typed failure has one stable HTTP meaning across routes.
For a raw router, implement the response protocol on an HTTP-facing error.
For a schema-declared API, specify the endpoint error and its status so
typed clients and the generated API specification use the same contract. The
HTTP API and response protocol shown here are marked unstable in Effect 4.1.7.

```ts test unstable=effect/http/HttpServerRespondable#Respondable,effect/http/HttpServerRespondable#symbol,effect/http/HttpServerRespondable#toResponse,effect/http/HttpServerResponse#HttpServerResponse,effect/http/HttpBody#HttpBodyError,effect/http/HttpServerResponse#schemaJson,effect/http/HttpServerResponse#toWeb,effect/http-api/HttpApiEndpoint#get,effect/http-api/HttpApi#make,effect/http-api/HttpApiGroup#make,effect/http-api/OpenApi#fromApi
import { it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { HttpBody, HttpServerRespondable, HttpServerResponse } from "effect/http"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { expect } from "vitest"

const missingStatus = 404
export class InvoiceMissing extends Schema.TaggedError<InvoiceMissing, {
  readonly brand: unique symbol
}>()(
  "InvoiceMissing", { id: Schema.String }, { httpApiStatus: missingStatus }
) implements HttpServerRespondable.Respondable {
  [HttpServerRespondable.symbol](): Effect.Effect<
    HttpServerResponse.HttpServerResponse, HttpBody.HttpBodyError
  > {
    return HttpServerResponse.schemaJson(InvoiceMissing)(this, { status: missingStatus })
  }
}

export const getInvoice = HttpApiEndpoint.get("getInvoice", "/invoices/:id", {
  params: { id: Schema.String },
  success: Schema.Struct({ id: Schema.String }),
  error: InvoiceMissing
})

it.effect("serves and documents the missing-invoice response", () =>
  Effect.gen(function* () {
    const failure = new InvoiceMissing({ id: "i1" })
    const response = yield* HttpServerRespondable.toResponse(failure)
    const wire = HttpServerResponse.toWeb(response)
    expect(wire.status).toBe(404)
    expect(yield* Effect.promise(() => wire.json())).toEqual({ _tag: "InvoiceMissing", id: "i1" })
    const api = HttpApi.make("test").add(HttpApiGroup.make("invoices").add(getInvoice))
    const operation = OpenApi.fromApi(api).paths["/invoices/{id}"]?.get
    expect(operation?.responses[wire.status]).toBeDefined()
  }))
```

Let handlers propagate the typed failure. If a domain error needs different
representations in different transports, map it at the HTTP boundary.
Reject a catch-all that turns database outages or defects into this 404.
Reporting is a separate policy. Reserve `ErrorReporter.ignore` for expected
failures that every reporter should suppress.
