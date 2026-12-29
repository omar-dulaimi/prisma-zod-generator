import { execFileSync } from 'child_process';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GENERATION_TIMEOUT } from './helpers';
import { prismaGenerateSync } from './helpers/prisma-generate';

/**
 * `@zod` rules on a list field are about the list, and `@db.VarChar(n)` limits each element. The
 * input schemas used to add a second `.array()` behind the rules, `z.array(z.string()).min(1).array()`,
 * so they rejected every valid list and accepted lists of lists.
 */
describe.each([
  ['Zod 4', { zodImportTarget: 'v4' }],
  ['Zod 3', { zodImportTarget: 'v3' }],
  ['jsonSchemaCompatible', { jsonSchemaCompatible: true }],
] as const)('@zod rules on list fields (%s)', (name, config) => {
  const REPO_ROOT = join(__dirname, '..');
  const root = join(REPO_ROOT, `test-env-list-rules-${name.replace(' ', '')}-${process.pid}`);
  const asText = 'jsonSchemaCompatible' in config;
  const zod = `zod${'zodImportTarget' in config ? `/${config.zodImportTarget}` : ''}`;

  type Schema = {
    safeParse: (value: unknown) => { success: boolean; data?: Record<string, unknown> };
  };
  let schemas: Record<string, Schema>;

  beforeAll(async () => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'config.json'), JSON.stringify(config));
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
  id     Int        @id
  /// @zod.min(1, "Pick a tag")
  tags   String[]
  /// @zod.max(2)
  codes  String[]   @db.VarChar(5)
  /// @zod.nonempty()
  counts Int[]
  /// @zod.length(2)
  bigs   BigInt[]
  /// @zod.min(1)
  prices Decimal[]
  /// @zod.min(1)
  days   DateTime[]
  /// @zod.min(1)
  roles  Role[]
  /// @zod.refine((v) => new Set(v).size === v.length)
  unique String[]
  /// @zod.import(["import { z as base } from '${zod}'"]).custom.use(base.array(base.string().min(2)).max(2))
  names  String[]   @db.VarChar(5)
  /// @zod.import(["import { z as base } from '${zod}'"]).custom.use(base.string().min(2).array().max(2))
  pairs  String[]   @db.VarChar(5)
  /// @zod.import(["import { z as base } from '${zod}'"]).custom.use(base.string().email())
  mails  String[]
  /// @zod.import(["import { z as base } from '${zod}'"]).custom.use(base.string().array().array())
  grid   Json?
}
`,
    );
    prismaGenerateSync(join(root, 'schema.prisma'), REPO_ROOT);
    schemas = (await import(
      join(root, 'generated/schemas/objects/index.ts')
    )) as unknown as typeof schemas;
  }, GENERATION_TIMEOUT);

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const day = asText ? '2020-01-01T00:00:00Z' : new Date(0);
  const big = (value: number) => (asText ? String(value) : BigInt(value));

  describe.each([
    ['ItemCreateInput', { id: 1 }],
    ['ItemCreateManyInput', { id: 1 }],
    ['ItemUpdateInput', {}],
    ['ItemUncheckedUpdateInput', {}],
  ])('%s', (input, rest) => {
    const parse = (field: string, value: unknown) => {
      const result = schemas[`${input}ObjectZodSchema`].safeParse({ ...rest, [field]: value });
      return result.success ? result.data?.[field] : 'rejected';
    };

    it.each([
      ['tags', ['a']],
      ['codes', ['abcde', 'a']],
      ['counts', [1]],
      ['bigs', [big(1), big(2)]],
      ['prices', [1.5]],
      ['days', [day]],
      ['roles', ['USER', 'ADMIN']],
      ['unique', ['a', 'b']],
      ['names', ['ab', 'cd']],
      ['pairs', ['ab', 'cd']],
      ['mails', ['a@example.com']],
    ])('%s accepts %o', (field, value) => {
      expect(parse(field, value)).toEqual(value);
      expect(parse(field, { set: value })).toEqual({ set: value });
      expect(parse(field, undefined)).toBeUndefined();
      expect(parse(field, [value])).toBe('rejected');
    });

    it.each([
      ['tags', []],
      ['codes', ['a', 'b', 'c']],
      // The native type limits each element
      ['codes', ['abcdef']],
      ['counts', []],
      ['counts', [1.5]],
      ['bigs', [big(1)]],
      ['prices', []],
      ['days', []],
      ['roles', []],
      ['roles', ['GUEST']],
      ['unique', ['a', 'a']],
      ['names', ['a']],
      ['names', ['ab', 'cd', 'ef']],
      ['pairs', ['a']],
      ['pairs', ['ab', 'cd', 'ef']],
      ['mails', ['a']],
    ])('%s rejects %o', (field, value) => {
      expect(parse(field, value)).toBe('rejected');
    });

    it('a Json field can still be a list of lists', () => {
      expect(parse('grid', [['a'], []])).toEqual([['a'], []]);
      expect(parse('grid', ['a'])).toBe('rejected');
    });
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
          include: ['generated/schemas/**/*.ts'],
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
