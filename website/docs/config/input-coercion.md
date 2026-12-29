---
id: input-coercion
title: Input Coercion
---

Coerce string values (as they arrive from an HTTP query string or a raw HTML form) into `Int`, `Float`, `BigInt`, `Decimal` and `Boolean` fields when validating input schemas.

## Overview

HTTP query parameters and raw form submissions arrive as strings — filter values like `"30"` or `"true"` fail against `z.number().int()` and `z.boolean()`. With `inputCoercion: true` the generator emits `z.coerce.number()` / `z.coerce.bigint()` for input types, and accepts `'true'`/`'false'` strings for booleans.

Enable it in the JSON config file or directly in the Prisma generator block:

```json
{
  "inputCoercion": true
}
```

```prisma
generator zod {
  provider      = "prisma-zod-generator"
  output        = "./generated/zod"
  inputCoercion = true
}
```

## What gets coerced

When enabled, coercion applies to every **DMMF input type** — the filter objects (`WhereInput`, `WhereUniqueInput`, `ScalarFilter`…), CRUD input objects (`CreateInput`, `UpdateInput`, `UncheckedCreateInput`…), `Select`/`Include` objects and their nested children — to the arguments of the generated CRUD schemas (`select`, `take`, `skip`, `skipDuplicates`), and to the **`input` variant**. The selections of `count`, `aggregate` and `groupBy` are the exception: they only accept a real `true`. Coercion does **not** apply to pure models, the `pure` and `result` variants, or operation result schemas, which keep strict `z.number()`, `z.boolean()`, etc., so read-model validation stays tight. (A field with its own `@zod.coerce()` annotation coerces everywhere.)

An annotated field keeps its full chain — `@zod.min(1)` on an `Int` with coercion enabled emits `z.coerce.number().int().min(1)`.

`Decimal` fields only coerce with [`decimalMode: "number"`](../reference/config-options.md). In the default mode the schemas in `objects/` already accept numeric strings and keep every digit. The `input` variant holds a Decimal as a number, which would round a large amount, so it keeps rejecting strings.

## Number coercion

:::caution Empty values become 0
Numbers use Zod's own `z.coerce`, which applies JavaScript's `Number(x)`: `''`, `null` and `[]` become `0`, and `true` becomes `1`. (`BigInt` does the same, except that it rejects `null`.) An HTML form sends `''` for a number field left blank, so drop empty strings before parsing, or add a bound such as `@zod.min(1)` where `0` is not a valid value.
:::

`null` is kept wherever Prisma allows it: `{ age: null }` and `{ age: { set: null } }` still clear a nullable field.

## Boolean coercion

Booleans are **not** coerced with `z.coerce.boolean()`. That constructor applies JavaScript's `Boolean(x)`, which:
- maps `'false'` to `true` and `''`, `null`, `[]` to `false`,
- flattens nested objects — a filter object like `{ posts: { where: ... } }` would validate as `true`,
- lets an **omitted** required `Boolean` silently pass as `false`.

Instead, the emitted boolean schema accepts exactly the strings `'true'` and `'false'` alongside real booleans, and rejects everything else, including `'1'`, `'yes'` and `'TRUE'`:
- on Zod 4 (`zodImportTarget: "v4"`, or `"auto"` with Zod 4 installed): `z.union([z.boolean(), z.stringbool({ truthy: ['true'], falsy: ['false'], case: 'sensitive' })])` — `z.stringbool()` alone would reject a real `true` or `false` from a JSON body;
- on Zod 3 (`"v3"`): `z.preprocess((v) => v === 'true' ? true : v === 'false' ? false : v, z.boolean())`.

Both forms survive `z.toJSONSchema()`.

## Validation examples

```typescript
UserWhereInput.parse({ age: "30" });                                   // { age: 30 }
UserWhereInput.parse({ age: { gte: "10", lte: "20" } });               // { age: { gte: 10, lte: 20 } }
UserWhereInput.parse({ verified: "false" });                           // { verified: false }
UserWhereInput.parse({ verified: true });                              // { verified: true }
UserInclude.parse({ posts: { where: { published: "true" } } });        // { posts: { where: { published: true } } }
UserFindMany.parse({ select: { name: "true" }, take: "10" });          // { select: { name: true }, take: 10 }
UserWhereInput.parse({ verified: "nope" });                            // ❌ throws
UserWhereInput.parse({ age: "abc" });                                  // ❌ throws
```

## Related Configuration

- [`@zod.coerce()`](../pipeline/zod-comments.md#type-coercion) — the per-field annotation; with this option both routes share the exact same emitted boolean form.
- [`dateTimeStrategy`](./datetime-strategy.md) — `DateTime` already coerces on input schemas by default, independently of this option.
- [`zodImportTarget`](../recipes/zod-import-targets.md) — selects the boolean coercion emission above.
- [`jsonSchemaCompatible`](./json-schema-compatibility.md) — wins over this option for `BigInt`, which then uses its JSON Schema format. `Int`, `Float` and `Boolean` still coerce, and still convert with `z.toJSONSchema()`.