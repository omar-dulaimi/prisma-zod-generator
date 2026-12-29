import { writeFileSync } from 'fs';
import { join } from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ConfigGenerator, TestEnvironment, GENERATION_TIMEOUT } from './helpers';

/**
 * Runtime behavior tests for the inputCoercion generator option.
 *
 * Earlier revisions of this test only text-matched the emitted source, so a
 * `z.coerce.boolean()` regression could sail straight through. These tests
 * generate the schemas and then parse realistic payloads through them — the
 * exact cases that motivated the option (HTTP query params arrive as strings) —
 * and compare what comes out: `'false'` parsing to `true` would also "succeed".
 *
 * Scope: only DMMF input types (everything under `objects/`, i.e. filters and
 * where/create/update inputs) and the arguments of the CRUD schemas are coerced;
 * `variants/input` is coerced and `variants/result` + `variants/pure` + `models/`
 * stay strict, because a value Prisma already produced never needs coercing and
 * coercing widens `z.input` to `unknown` for nothing.
 */
interface Schema {
  safeParse: (value: unknown) => { success: boolean; data?: unknown };
}

const REJECTED = 'rejected';

/** What a value comes out as, or REJECTED. */
function parse(schema: Schema, value: unknown): unknown {
  const result = schema.safeParse(value);
  return result.success ? result.data : REJECTED;
}

const SCHEMA = `generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "postgresql"
}

generator zod {
  provider = "node ./lib/generator.js"
  output   = "./generated/schemas"
  config   = "./config.json"
}

model User {
  id        Int      @id @default(autoincrement())
  email     String   @unique
  name      String?
  /// @zod.min(1)
  age       Int?
  score     Float?
  verified  Boolean
  /// @zod.describe('Subscribed to the newsletter')
  newsletter Boolean?
  balance   Decimal?
  /// @zod.describe('Credit limit')
  credit    Decimal?
  clicks    BigInt?
  createdAt DateTime @default(now())
  posts     Post[]
}

model Post {
  id        Int      @id @default(autoincrement())
  title     String
  published Boolean?
  author    User?    @relation(fields: [authorId], references: [id])
  authorId  Int?
}
`;

async function generate(name: string, options: Record<string, unknown>) {
  const env = await TestEnvironment.createTestEnv(name);
  const config = {
    ...ConfigGenerator.createBasicConfig(),
    inputCoercion: true,
    addSelectType: true,
    addIncludeType: true,
    ...options,
  };
  writeFileSync(join(env.testDir, 'config.json'), JSON.stringify(config, null, 2));
  writeFileSync(env.schemaPath, SCHEMA);
  await env.runGeneration();

  const load = async (file: string, exportName: string): Promise<Schema> => {
    const module = (await import(join(env.outputDir, 'schemas', file))) as Record<string, Schema>;
    expect(module[exportName], `${exportName} should be exported by ${file}`).toBeDefined();
    return module[exportName];
  };
  return { env, load };
}

// The 'v3' output also runs on the installed Zod 4, so both forms can be held to one behavior.
describe.each(['auto', 'v3'])('inputCoercion at runtime (zodImportTarget: %s)', (target) => {
  let env: TestEnvironment;
  let UserWhere: Schema;
  let UserCreate: Schema;
  let UserUpdate: Schema;
  let UserInclude: Schema;
  let UserFindMany: Schema;
  let UserFindFirst: Schema;
  let UserFindUnique: Schema;
  let UserCount: Schema;
  let UserCreateMany: Schema;
  let UserCreateManyAndReturn: Schema;
  let UserInputVariant: Schema;
  let UserResultVariant: Schema;
  let UserPureVariant: Schema;

  beforeAll(async () => {
    const generated = await generate(`input-coercion-${target}`, { zodImportTarget: target });
    env = generated.env;
    const { load } = generated;
    const object = (name: string) => load(`objects/${name}.schema.ts`, `${name}ObjectSchema`);

    UserWhere = await object('UserWhereInput');
    UserCreate = await object('UserCreateInput');
    UserUpdate = await object('UserUpdateInput');
    UserInclude = await object('UserInclude');
    UserFindMany = await load('findManyUser.schema.ts', 'UserFindManyZodSchema');
    UserFindFirst = await load('findFirstUser.schema.ts', 'UserFindFirstZodSchema');
    UserFindUnique = await load('findUniqueUser.schema.ts', 'UserFindUniqueZodSchema');
    UserCount = await load('countUser.schema.ts', 'UserCountZodSchema');
    UserCreateMany = await load('createManyUser.schema.ts', 'UserCreateManyZodSchema');
    UserCreateManyAndReturn = await load(
      'createManyAndReturnUser.schema.ts',
      'UserCreateManyAndReturnZodSchema',
    );
    UserInputVariant = await load('variants/input/User.input.ts', 'UserInputSchema');
    UserResultVariant = await load('variants/result/User.result.ts', 'UserResultSchema');
    UserPureVariant = await load('variants/pure/User.pure.ts', 'UserModelSchema');
  }, GENERATION_TIMEOUT);

  afterAll(() => env.cleanup());

  describe('booleans', () => {
    it("reads 'false' as false and 'true' as true", () => {
      expect(parse(UserWhere, { verified: 'false' })).toEqual({ verified: false });
      expect(parse(UserWhere, { verified: 'true' })).toEqual({ verified: true });
      expect(parse(UserWhere, { verified: { equals: 'false' } })).toEqual({
        verified: { equals: false },
      });
      expect(parse(UserWhere, { newsletter: 'false' })).toEqual({ newsletter: false });
    });

    it('keeps real booleans', () => {
      expect(parse(UserWhere, { verified: false })).toEqual({ verified: false });
      expect(parse(UserWhere, { verified: { not: { equals: false } } })).toEqual({
        verified: { not: { equals: false } },
      });
    });

    it.each(['', 'nope', '0', '1', 'no', 'yes', 'on', 'TRUE'])('rejects %j', (value) => {
      expect(parse(UserWhere, { verified: value })).toBe(REJECTED);
      expect(parse(UserWhere, { verified: { equals: value } })).toBe(REJECTED);
    });
  });

  describe('numbers', () => {
    it('converts numeric strings in filters', () => {
      expect(parse(UserWhere, { age: '30' })).toEqual({ age: 30 });
      expect(parse(UserWhere, { age: { gte: '10', lte: '20' } })).toEqual({
        age: { gte: 10, lte: 20 },
      });
      expect(parse(UserWhere, { score: '9.5' })).toEqual({ score: 9.5 });
      expect(parse(UserWhere, { clicks: '9007199254740993' })).toEqual({
        clicks: 9007199254740993n,
      });
    });

    it('applies @zod annotations to the converted value', () => {
      // age carries /// @zod.min(1)
      expect(parse(UserWhere, { age: '0' })).toBe(REJECTED);
      expect(parse(UserWhere, { age: '1' })).toEqual({ age: 1 });
    });

    it('rejects strings that are not numbers', () => {
      expect(parse(UserWhere, { age: 'abc' })).toBe(REJECTED);
      expect(parse(UserWhere, { clicks: 'abc' })).toBe(REJECTED);
    });

    it('keeps every digit of a Decimal', () => {
      expect(parse(UserWhere, { balance: '12345678901234567.89' })).toEqual({
        balance: '12345678901234567.89',
      });
    });
  });

  describe('create and update input', () => {
    const base = { email: 'a@b.c', verified: true };

    it('rejects a payload with the required Boolean omitted', () => {
      // Boolean(undefined) is false, so z.coerce.boolean() would accept this
      expect(parse(UserCreate, { email: 'a@b.c' })).toBe(REJECTED);
    });

    it('converts strings', () => {
      expect(
        parse(UserCreate, { ...base, verified: 'false', age: '31', score: '8.5', clicks: '42' }),
      ).toEqual({ ...base, verified: false, age: 31, score: 8.5, clicks: 42n });
      expect(parse(UserUpdate, { age: { increment: '2' } })).toEqual({ age: { increment: 2 } });
    });

    it('clears a nullable field instead of writing 0', () => {
      for (const field of ['name', 'age', 'score', 'clicks', 'balance', 'newsletter']) {
        expect(parse(UserUpdate, { [field]: null })).toEqual({ [field]: null });
        expect(parse(UserUpdate, { [field]: { set: null } })).toEqual({ [field]: { set: null } });
      }
      expect(parse(UserUpdate, { verified: { set: null } })).toBe(REJECTED);
    });
  });

  describe('CRUD arguments', () => {
    it('keeps nested objects instead of flattening them to true', () => {
      // Boolean({ where: ... }) is true, so z.coerce.boolean() would lose the filter
      expect(parse(UserInclude, { posts: { where: { published: 'false' } } })).toEqual({
        posts: { where: { published: false } },
      });
    });

    it('converts take and skip', () => {
      expect(parse(UserFindMany, { take: '10', skip: '5' })).toEqual({ take: 10, skip: 5 });
      expect(parse(UserFindMany, { take: 10, skip: 5 })).toEqual({ take: 10, skip: 5 });
      expect(parse(UserCount, { take: '10', skip: '5' })).toEqual({ take: 10, skip: 5 });
    });

    it('converts select the same way in every find operation', () => {
      const where = { id: 1 };
      const select = {
        name: 'true',
        email: 'false',
        _count: 'true',
        posts: { where: { published: 'false' } },
      };
      const converted = {
        name: true,
        email: false,
        _count: true,
        posts: { where: { published: false } },
      };
      expect(parse(UserFindUnique, { where, select })).toEqual({ where, select: converted });
      expect(parse(UserFindMany, { select })).toEqual({ select: converted });
      expect(parse(UserFindFirst, { select })).toEqual({ select: converted });
      expect(parse(UserFindMany, { select: { name: 'nope' } })).toBe(REJECTED);
    });

    it('converts skipDuplicates', () => {
      const data = [{ email: 'a@b.c', verified: true }];
      for (const schema of [UserCreateMany, UserCreateManyAndReturn]) {
        expect(parse(schema, { data, skipDuplicates: 'false' })).toEqual({
          data,
          skipDuplicates: false,
        });
      }
    });
  });

  describe('variants', () => {
    // Variants carry the model's full shape, so these payloads need the complete record.
    const strings = {
      id: '1',
      email: 'a@b.c',
      age: '30',
      score: '9.5',
      verified: 'true',
      newsletter: 'false',
      clicks: '42',
      createdAt: '2026-01-01T00:00:00.000Z',
      posts: [],
    };
    const converted = {
      id: 1,
      email: 'a@b.c',
      age: 30,
      score: 9.5,
      verified: true,
      newsletter: false,
      clicks: 42n,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      posts: [],
    };
    const values = { ...converted, name: null, balance: 10.5, credit: 10.5 };

    it('converts strings in the input variant', () => {
      expect(parse(UserInputVariant, strings)).toEqual(converted);
    });

    it('does not round Decimals in the input variant', () => {
      // The variant holds a Decimal as a number, which cannot keep these digits
      for (const field of ['balance', 'credit']) {
        expect(parse(UserInputVariant, { ...strings, [field]: '12345678901234567.89' })).toBe(
          REJECTED,
        );
      }
    });

    it.each(['age', 'score', 'verified', 'newsletter', 'clicks'])(
      'stays strict for %s in the result and pure variants',
      (field) => {
        const payload = { ...values, [field]: strings[field as keyof typeof strings] };
        for (const variant of [UserResultVariant, UserPureVariant]) {
          expect(parse(variant, values)).toEqual(values);
          expect(parse(variant, payload)).toBe(REJECTED);
        }
      },
    );
  });
});

describe('inputCoercion with other options', () => {
  let env: TestEnvironment;

  afterEach(() => env.cleanup());

  it(
    "converts Decimal strings when decimalMode is 'number'",
    async () => {
      const generated = await generate('input-coercion-decimal', { decimalMode: 'number' });
      env = generated.env;
      const { load } = generated;
      const UserWhere = await load(
        'objects/UserWhereInput.schema.ts',
        'UserWhereInputObjectSchema',
      );
      const UserInput = await load('variants/input/User.input.ts', 'UserInputSchema');
      const required = {
        id: 1,
        email: 'a@b.c',
        verified: true,
        createdAt: new Date(0),
        posts: [],
      };

      for (const field of ['balance', 'credit']) {
        expect(parse(UserWhere, { [field]: '10.5' })).toEqual({ [field]: 10.5 });
        expect(parse(UserInput, { ...required, [field]: '10.5' })).toEqual({
          ...required,
          [field]: 10.5,
        });
      }
    },
    GENERATION_TIMEOUT,
  );

  it(
    'still converts to JSON Schema with jsonSchemaCompatible',
    async () => {
      const generated = await generate('input-coercion-json-schema', {
        jsonSchemaCompatible: true,
      });
      env = generated.env;
      const UserInput = await generated.load('variants/input/User.input.ts', 'UserInputSchema');

      const { properties } = z.toJSONSchema(UserInput as unknown as z.ZodType);
      expect(properties).toMatchObject({
        id: { type: 'integer' },
        verified: { anyOf: [{ type: 'boolean' }, { type: 'boolean' }] },
      });
    },
    GENERATION_TIMEOUT,
  );
});
