# Effect SQL and Drizzle

## Choose

- `const sql = yield* SqlClient.SqlClient` from `effect/sql`. Bind values in tagged templates. `sql("identifier")` escapes identifiers; reserve `sql.unsafe` and `sql.literal` for trusted SQL text.
- The app layer acquires and closes one client/pool per scope. Keep credentials redacted. Check driver and Drizzle exports in the consuming package. Use compatible Effect-native builders directly; ordinary Drizzle promises need a separate adapter.
- [SQLite](./sqlite.md) covers initialization, transactions and backup. Wrap dependent writes with `sql.withTransaction(effect)`. Translate SQL and schema failures **outside** the transaction so COMMIT failures get the same typed error and redacted cause. Retry only a classified transient error when the entire unit is safe to replay.

## Encode and decode JSON rows

`SqlSchema.findOne`, `findOneOption`, `findAll` and `void` take `{ Request, Result, execute }` (omit `Result` for `void`). `execute` gets the encoded request; the result schema checks every returned row in `findAll`. `findOne` fails with `Cause.NoSuchElementError` on no rows; use `findOneOption` for optional results. A result generic alone validates nothing.

For JSON in `TEXT`, use `Schema.fromJsonString` on the column in both directions. The fake below captures the encoded binding and returns driver-shaped data.

```ts test
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SqlSchema } from "effect/sql";
import { expect } from "vitest";

const ItemIdSchema = Schema.NonEmptyString.pipe(Schema.brand("ItemId"));

class ItemTags extends Schema.Class<
  ItemTags,
  { readonly brand: unique symbol }
>("app/ItemTags")({ labels: Schema.Array(Schema.NonEmptyString) }) {}

class Item extends Schema.Class<Item, { readonly brand: unique symbol }>(
  "app/Item"
)({
  id: ItemIdSchema,
  title: Schema.NonEmptyString,
  tags: Schema.fromJsonString(ItemTags),
}) {}

it.effect("encodes and decodes JSON TEXT columns through SqlSchema", () =>
  Effect.gen(function* checkSqliteJson() {
    const stored: {
      readonly id: string;
      readonly title: string;
      readonly tags: string;
    }[] = [];

    const findOne = SqlSchema.findOne({
      Request: Item,
      Result: Item,
      execute: (row) => {
        stored.push(row);

        return Effect.succeed([row]);
      },
    });

    const input = Item.make({
      id: ItemIdSchema.make("item-1"),
      title: "Notes",
      tags: ItemTags.make({ labels: ["wal", "backup"] }),
    });

    const decoded = yield* findOne(input);
    expect(stored[0]?.tags).toBe('{"labels":["wal","backup"]}');
    expect(decoded).toEqual(input);
  })
);

it.effect("checks every row before returning a list", () =>
  Effect.gen(function* checkRows() {
    const list = SqlSchema.findAll({
      Request: Schema.String,
      Result: Item,
      execute: (tags) =>
        Effect.succeed([
          { id: "first", title: "Good", tags: '{"labels":["a"]}' },
          { id: "second", title: "Next", tags },
        ]),
    });

    const rows = yield* list('{"labels":["b"]}');
    expect(rows.map((row) => row.tags.labels)).toEqual([["a"], ["b"]]);
    expect(yield* Effect.flip(list('{"labels":[0]}'))).toBeInstanceOf(
      Schema.SchemaError
    );
  })
);
```
