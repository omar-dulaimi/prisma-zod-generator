import { execFileSync } from 'child_process';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { mapAnnotationsToZodSchema, parseZodAnnotations } from '../src/parsers/zod-comments';
import { GENERATION_TIMEOUT } from './helpers';
import { prismaGenerateSync } from './helpers/prisma-generate';

/**
 * Pure models and array-based variants can emit a BigInt or a DateTime as a string. Rules about the
 * value used to be put on that string as they were: `.min(100)` then measured its length, a date
 * bound rejected every date, and behind `dateTimeStrategy: "isoString"`'s transform there is no
 * `.min()` at all.
 */
describe('@zod bounds on a BigInt or DateTime that is emitted as a string', () => {
  const REPO_ROOT = join(__dirname, '..');
  const root = join(REPO_ROOT, `test-env-bounds-on-strings-${process.pid}`);

  const configs = {
    json: { jsonSchemaCompatible: true },
    jsonV3: { jsonSchemaCompatible: true, zodImportTarget: 'v3' },
    jsonDate: { jsonSchemaCompatible: true, jsonSchemaOptions: { dateTimeFormat: 'isoDate' } },
    jsonNumber: { jsonSchemaCompatible: true, jsonSchemaOptions: { bigIntFormat: 'number' } },
    iso: { dateTimeStrategy: 'isoString' },
    isoV3: { dateTimeStrategy: 'isoString', zodImportTarget: 'v3' },
    decimalText: { decimalMode: 'string' },
    decimalObject: { decimalMode: 'decimal' },
  };
  type Config = keyof typeof configs;

  type Schema = {
    safeParse: (value: unknown) => {
      success: boolean;
      data?: unknown;
      error?: { issues: Array<{ message: string }> };
    };
  };
  type Output = 'models' | 'variants';
  const fields = {} as Record<Config, Record<Output, Record<string, Schema>>>;

  beforeAll(async () => {
    mkdirSync(root, { recursive: true });
    const names = Object.keys(configs) as Config[];
    for (const name of names) {
      writeFileSync(
        join(root, `${name}.json`),
        JSON.stringify({
          pureModels: true,
          variants: [{ name: 'input', suffix: 'In' }],
          emit: { crud: false, objects: false, results: false },
          ...configs[name],
        }),
      );
    }
    writeFileSync(
      join(root, 'schema.prisma'),
      `datasource db {
  provider = "postgresql"
}

generator client {
  provider = "prisma-client-js"
  output   = "./client"
}
${names
  .map(
    // Without a block called `zod`, the generator ignores every `output`
    (name, index) => `
generator ${index === 0 ? 'zod' : name} {
  provider = "node ./lib/generator.js"
  output   = "./${name}"
  config   = "./${name}.json"
}
`,
  )
  .join('')}
model T {
  id       Int       @id
  /// @zod.min(100).max(9007199254740993, "too big")
  big      BigInt
  /// @zod.gt(9).lt(20)
  between  BigInt?
  /// @zod.positive()
  positive BigInt
  /// @zod.max(BigInt(5))
  written  BigInt
  /// @zod.coerce().gte(5)
  coerced  BigInt
  /// @zod.default(7)
  seven    BigInt
  /// @zod.min(2)
  list     BigInt[]
  /// @zod.min(new Date("2020-01-01"))
  from     DateTime
  /// @zod.max(new Date("2020-01-01"), "too late")
  until    DateTime?
  /// @zod.min(5)
  price    Decimal
}
`,
    );
    prismaGenerateSync(join(root, 'schema.prisma'), REPO_ROOT);
    for (const name of names) {
      const load = async (output: Output, exportName: string) => {
        const schemas = (await import(join(root, name, 'schemas', output, 'index.ts'))) as Record<
          string,
          { shape: Record<string, Schema> }
        >;
        return schemas[exportName].shape;
      };
      fields[name] = {
        models: await load('models', 'TSchema'),
        variants: await load('variants', 'TInSchema'),
      };
    }
  }, GENERATION_TIMEOUT);

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** What `field` turns a value into, or what it says about it */
  const parseWith = (output: Output, config: Config, field: string, value: unknown) => {
    const { success, data, error } = fields[config][output][field].safeParse(value);
    return success ? data : `rejected: ${error?.issues.map((issue) => issue.message).join(' / ')}`;
  };
  const rejected = expect.stringMatching(/^rejected/);

  describe.each(['models', 'variants'] as const)('in %s/', (output) => {
    const parse = (config: Config, field: string, value: unknown) =>
      parseWith(output, config, field, value);

    describe.each(['json', 'jsonV3', 'jsonDate'] as const)('a BigInt as digits (%s)', (config) => {
      it.each([
        ['big', '99', 'rejected: Too small: expected bigint to be >=100'],
        ['big', '100', '100'],
        // As numbers these two are the same
        ['big', '9007199254740993', '9007199254740993'],
        ['big', '9007199254740994', 'rejected: too big'],
        ['between', '9', rejected],
        ['between', '10', '10'],
        ['between', '19', '19'],
        ['between', '20', rejected],
        ['between', undefined, undefined],
        ['positive', '0', rejected],
        ['positive', '1', '1'],
        ['written', '6', 'rejected: Too big: expected bigint to be <=5'],
        ['written', '5', '5'],
        ['coerced', 5, '5'],
        ['coerced', 4n, rejected],
        ['seven', undefined, '7'],
        ['list', ['1'], rejected],
        ['list', ['1', '2'], ['1', '2']],
        // Not a number at all: reported once, as the format error it is
        ['big', 'x', 'rejected: Invalid bigint string'],
      ])('%s: %o becomes %o', (field, value, expected) => {
        expect(parse(config, field, value)).toEqual(expected);
      });
    });

    it('a BigInt as a number keeps number bounds', () => {
      expect(parse('jsonNumber', 'big', 99)).toEqual(rejected);
      expect(parse('jsonNumber', 'big', 100)).toBe(100);
      expect(parse('jsonNumber', 'coerced', '5')).toBe(5);
      expect(parse('jsonNumber', 'coerced', '4')).toEqual(rejected);
      expect(parse('jsonNumber', 'seven', undefined)).toBe(7);
      expect(parse('jsonNumber', 'written', 5)).toBe(5);
      expect(parse('jsonNumber', 'written', 6)).toEqual(rejected);
    });

    it.each([
      ['json', '2019-12-31T23:59:59.999Z', '2020-01-01T00:00:00.000Z'],
      ['jsonV3', '2019-12-31T23:59:59.999Z', '2020-01-01T00:00:00.000Z'],
      ['jsonDate', '2019-12-31', '2020-01-01'],
      ['iso', '2019-12-31T23:59:59.999Z', '2020-01-01T00:00:00.000Z'],
      ['isoV3', '2019-12-31T23:59:59.999Z', '2020-01-01T00:00:00.000Z'],
    ] as const)('a DateTime as text (%s) is compared as a date', (config, before, first) => {
      const accepted = config.startsWith('iso') ? new Date(first) : first;

      expect(parse(config, 'from', before)).toBe('rejected: Date is too early');
      expect(parse(config, 'from', first)).toEqual(accepted);
      expect(parse(config, 'until', first)).toEqual(accepted);
      expect(parse(config, 'until', first.replace('2020', '2021'))).toBe('rejected: too late');
      expect(parse(config, 'until', undefined)).toBeUndefined();
    });
  });

  it('a Decimal variant field that is no number has no number rules', () => {
    // As text, `.min(5)` would ask for five characters. A Prisma.Decimal has no such method.
    expect(parseWith('variants', 'decimalText', 'price', '12')).toBe('12');
    expect(fields.decimalObject.variants.price).toBeDefined();
    expect(parseWith('variants', 'iso', 'price', 4)).toEqual(rejected);
  });

  it('a bound that only exists at runtime is used as written', () => {
    const context = {
      modelName: 'T',
      fieldName: 'f',
      fieldType: 'BigInt',
      comment: '@zod.lte(limits.big())',
      isOptional: false,
      isList: false,
      baseSchema: 'z.string()',
    };
    const { annotations } = parseZodAnnotations(context.comment, context);

    expect(mapAnnotationsToZodSchema(annotations, context).schemaChain).toBe(
      ".refine((v) => !/^-?\\d+$/.test(v) || BigInt(v) <= limits.big(), 'Too big: expected bigint to be <=limits.big()')",
    );
  });

  it.each(['models', 'variants'] as const)('%s/ still convert to JSON Schema', (output) => {
    const shape = fields.json[output] as unknown as Record<string, z.ZodType>;
    const type = (field: string) => z.toJSONSchema(shape[field], { io: 'input' }).type;

    for (const field of ['big', 'positive', 'coerced', 'seven', 'from']) {
      expect(type(field), field).toBe('string');
    }
    expect(type('list')).toBe('array');
  });

  it(
    'type-checks',
    () => {
      writeFileSync(
        join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'es2022',
            module: 'preserve',
            moduleResolution: 'bundler',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            types: ['node'],
            typeRoots: [join(REPO_ROOT, 'node_modules', '@types')],
          },
          include: ['*/schemas/models/*.ts', '*/schemas/variants/*.ts'],
        }),
      );

      let errors = '';
      try {
        execFileSync(
          join(REPO_ROOT, 'node_modules', '.bin', 'tsc'),
          ['-p', join(root, 'tsconfig.json')],
          { encoding: 'utf-8', stdio: 'pipe' },
        );
      } catch (error) {
        errors = (error as { stdout?: string }).stdout || String(error);
      }
      expect(errors).toBe('');
    },
    GENERATION_TIMEOUT,
  );
});
