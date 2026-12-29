import { execFileSync } from 'child_process';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GENERATION_TIMEOUT } from './helpers';
import { prismaGenerateSync } from './helpers/prisma-generate';

/**
 * Array-based variants, `"variants": [{ "name": "input" }]`, used to paste the text of a
 * `@zod` annotation behind the finished type. `z.number().optional().min(1)` and
 * `z.number().coerce()` don't exist, so one such field made the whole variants index throw.
 */
describe.each(['v4', 'v3'] as const)('array-based variants with @zod rules (zod/%s)', (target) => {
  const REPO_ROOT = join(__dirname, '..');
  const root = join(REPO_ROOT, `test-env-array-variants-${target}-${process.pid}`);

  type Schema = {
    safeParse: (value: unknown) => { success: boolean; data?: Record<string, unknown> };
  };
  let variants: Record<string, Schema>;

  beforeAll(async () => {
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({
        zodImportTarget: target,
        variants: [
          { name: 'input', suffix: 'In' },
          {
            name: 'api',
            suffix: 'Api',
            makeOptional: ['plain'],
            additionalValidation: {
              plain: '@zod.max(5)',
              count: '@zod.max(10)',
              both: `@zod.import(["import { z as extra } from 'zod/${target}'"]).custom.use(extra.string().max(1))`,
            },
          },
          { name: 'full', suffix: 'Full', transformOptionalToRequired: true },
          { name: 'loose', suffix: 'Loose', removeValidation: true },
        ],
      }),
    );
    writeFileSync(
      join(root, 'schema.prisma'),
      `datasource db {
  provider = "postgresql"
}

generator client {
  provider = "prisma-client-js"
  output   = "./client"
}

generator zod {
  provider = "node ./lib/generator.js"
  output   = "./generated"
  config   = "./config.json"
}

enum Role {
  USER
  ADMIN
}

model Item {
  id      Int     @id
  /// @zod.min(1)
  count   Int?
  /// @zod.coerce().min(18)
  age     Int?
  /// @zod.coerce()
  active  Boolean
  /// @zod.min(9007199254740993)
  big     BigInt
  /// @zod.trim().min(2)
  name    String?
  /// @zod.min(1)
  tags    String[]
  /// @zod.default(7)
  size    Int?
  /// @zod.custom.use(z.string().startsWith("x"))
  code    String?
  /// @zod.describe("What the item may be used for")
  roles   Role[]
  plain   Int
  /// At least two letters. @zod.min(2) See https://example.com (the docs).
  prose   String
  /// @zod.min(2)
  /// @zod.max(3)
  both    String
  /// @zod.custom.use(z.array(z.object({ kind: z.enum(["a"]), sizes: z.array(z.string().min(1)) })))
  nested  Json?
  /// @zod.import(["import { z as base } from 'zod/${target}'"]).custom.use(base.string().max(2))
  foreign String
  /// @zod.enum(["a", "b"])
  letter  String?
  /// @zod.string().httpUrl()
  link    String
  /// @zod.transform((v) => v.toUpperCase())
  upper   String?
  /// @zod.email().or(z.literal(""))
  contact String
}
`,
    );
    prismaGenerateSync(join(root, 'schema.prisma'), REPO_ROOT);
    variants = (await import(join(root, 'generated/schemas/variants/index.ts'))) as typeof variants;
  }, GENERATION_TIMEOUT);

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const valid = {
    id: 1,
    count: 5,
    age: 20,
    active: true,
    big: 9007199254740993n,
    name: 'ab',
    tags: ['a'],
    size: 1,
    code: 'xa',
    roles: ['USER'],
    plain: 1,
    prose: 'ab',
    both: 'ab',
    nested: [{ kind: 'a', sizes: ['s'] }],
    foreign: 'ab',
    letter: 'a',
    link: 'https://example.com',
    upper: 'AB',
    contact: '',
  };

  /** What the variant turns one field into when the others are valid, or 'rejected' */
  const parse = (variant: string, field: keyof typeof valid, value: unknown) => {
    const data = { ...valid, ...(variant === 'Api' && { both: 'a' }), [field]: value };
    const result = variants[`Item${variant}Schema`].safeParse(data);
    return result.success ? result.data?.[field] : 'rejected';
  };

  it.each(['In', 'Api', 'Full', 'Loose'])('%s accepts valid data', (variant) => {
    expect(parse(variant, 'id', 1)).toBe(1);
  });

  it.each([
    // An optional field keeps its rule, and may still be left out
    ['count', 1, 1],
    ['count', 0, 'rejected'],
    ['count', undefined, undefined],
    ['name', ' ab ', 'ab'],
    ['name', ' a ', 'rejected'],
    ['name', null, null],
    ['age', '18', 18],
    ['age', '17', 'rejected'],
    ['age', undefined, undefined],
    ['active', 'false', false],
    ['active', 'no', 'rejected'],
    // A number would round this bound to 9007199254740992
    ['big', 9007199254740992n, 'rejected'],
    ['big', 9007199254740993n, 9007199254740993n],
    ['tags', [], 'rejected'],
    ['size', undefined, 7],
    ['code', 'a', 'rejected'],
    ['code', undefined, undefined],
    ['roles', ['USER', 'ADMIN'], ['USER', 'ADMIN']],
    ['roles', 'USER', 'rejected'],
    ['prose', 'a', 'rejected'],
    ['both', 'a', 'rejected'],
    ['both', 'abcd', 'rejected'],
    ['nested', [{ kind: 'a', sizes: [''] }], 'rejected'],
    ['nested', undefined, undefined],
    ['foreign', 'abc', 'rejected'],
    ['letter', 'c', 'rejected'],
    ['letter', undefined, undefined],
    // Zod 3 has no check for this, so there it stays a plain string
    ['link', 'ftp://example.com', target === 'v4' ? 'rejected' : 'ftp://example.com'],
    // Not called for a missing value
    ['upper', 'ab', 'AB'],
    ['upper', undefined, undefined],
    ['contact', 'a@example.com', 'a@example.com'],
    ['contact', 'a', 'rejected'],
  ] as const)('input: %s %o becomes %o', (field, value, expected) => {
    expect(parse('In', field, value)).toEqual(expected);
  });

  it.each([
    // Its own rules apply together with the annotation, before the field is made optional
    ['plain', 5, 5],
    ['plain', 6, 'rejected'],
    ['plain', undefined, undefined],
    ['count', 0, 'rejected'],
    ['count', 11, 'rejected'],
    // A schema of its own replaces the one from the annotation
    ['both', 'a', 'a'],
    ['both', 'ab', 'rejected'],
  ] as const)(
    'additionalValidation and makeOptional: %s %o becomes %o',
    (field, value, expected) => {
      expect(parse('Api', field, value)).toEqual(expected);
    },
  );

  it('transformOptionalToRequired keeps the rules', () => {
    expect(parse('Full', 'count', undefined)).toBe('rejected');
    expect(parse('Full', 'count', 0)).toBe('rejected');
    expect(parse('Full', 'count', 1)).toBe(1);
  });

  it('removeValidation drops them', () => {
    expect(parse('Loose', 'count', 0)).toBe(0);
    expect(parse('Loose', 'big', 0n)).toBe(0n);
    expect(parse('Loose', 'active', 'false')).toBe('rejected');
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
          include: ['generated/schemas/variants/*.ts'],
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
