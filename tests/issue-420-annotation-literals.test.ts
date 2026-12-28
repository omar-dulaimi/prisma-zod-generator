import { execFileSync } from 'child_process';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  extractFieldComment,
  FieldCommentContext,
  findBalancedParentheses,
  mapAnnotationsToZodSchema,
  parseZodAnnotations,
} from '../src/parsers/zod-comments';
import { GENERATION_TIMEOUT } from './helpers';
import { prismaGenerateSync } from './helpers/prisma-generate';

/**
 * Issue #420: `@zod` arguments were cut at a `)` or split at a `,` that belonged to a regex or a
 * string, and a BigInt field got `number` bounds.
 */

/** The chain an annotation becomes, through the same three steps the generator runs. */
function emit(comment: string, field: Partial<FieldCommentContext> = {}): string {
  const context: FieldCommentContext = {
    modelName: 'T',
    fieldName: 'f',
    fieldType: 'String',
    comment,
    isOptional: false,
    isList: false,
    ...field,
  };
  const { normalizedComment } = extractFieldComment(context);
  const { annotations, parseErrors } = parseZodAnnotations(normalizedComment, context);
  const { schemaChain, errors } = mapAnnotationsToZodSchema(annotations, context, 'v4');
  expect([...parseErrors, ...errors]).toEqual([]);
  return schemaChain;
}

describe('issue #420: literals in @zod arguments', () => {
  describe('a bracket, comma or quote inside a regex is part of the regex', () => {
    it.each([
      ['@zod.regex(/[)]/i)', '.regex(/[)]/i)'],
      ['@zod.regex(/a,b/, "letters a,b")', ".regex(/a,b/, 'letters a,b')"],
      ['@zod.regex(/^[a-z(]+$/).max(9)', '.regex(/^[a-z(]+$/).max(9)'],
      ['@zod.regex(/\\(\\d+,/).min(2)', '.regex(/\\(\\d+,/).min(2)'],
      ['@zod.regex(/["\']/)', '.regex(/["\']/)'],
      ['@zod.regex(/[/)]/)', '.regex(/[/)]/)'],
      ['@zod.regex(/a\\/b,c/).min(2)', '.regex(/a\\/b,c/).min(2)'],
      ['@zod.regex(/a.b/s)', '.regex(/a.b/s)'],
      ['@zod.refine((v) => !/[)]/.test(v), "no )")', ".refine((v) => !/[)]/.test(v), 'no )')"],
      [
        '@zod.refine((v) => { return /[(,]/.test(v) }, "a, b")',
        ".refine((v) => { return /[(,]/.test(v) }, 'a, b')",
      ],
    ])('%s', (annotation, expected) => {
      expect(emit(annotation)).toBe(expected);
    });

    it('also when @zod.custom.use() looks for its closing parenthesis', () => {
      const argument = 'z.string().regex(/[)]/i)';
      expect(findBalancedParentheses(`${argument}).optional()`, 0)).toBe(argument.length);
    });

    it('but a division is not a regex', () => {
      const annotation = '@zod.refine((v) => v / 2 > 1, "no trailing /, please")';
      expect(emit(annotation, { fieldType: 'Float' })).toBe(
        ".refine((v) => v / 2 > 1, 'no trailing /, please')",
      );
    });
  });

  describe('a quoted argument is always emitted as a string', () => {
    it.each([
      ['@zod.includes(").max(1")', ".includes(').max(1')"],
      [
        '@zod.min(2, "a, b (c)").max(9, "too long :)")',
        ".min(2, 'a, b (c)').max(9, 'too long :)')",
      ],
      // These used to be mistaken for a function call and emitted without their quotes
      ['@zod.min(1, "name(s) required")', ".min(1, 'name(s) required')"],
      ['@zod.includes("max(1)")', ".includes('max(1)')"],
      ['@zod.enum(["admin(s)", "user"])', "z.enum(['admin(s)', 'user'])"],
      // Escaped quotes and backslashes stand for themselves
      ['@zod.endsWith("\\\\")', ".endsWith('\\\\')"],
      ['@zod.includes("\\")").min(2)', ".includes('\")').min(2)"],
    ])('%s', (annotation, expected) => {
      expect(emit(annotation)).toBe(expected);
    });

    it.each([
      ['@zod.default(new Date())', '.default(new Date())', 'DateTime'],
      ['@zod.min(BigInt(0))', '.min(BigInt(0))', 'BigInt'],
      ['@zod.regex(new RegExp("a(b", "i"))', '.regex(new RegExp("a(b", "i"))', 'String'],
      ['@zod.regex(/a/, message("a"))', '.regex(/a/, message("a"))', 'String'],
      ['@zod.startsWith(prefix("a"))', '.startsWith(prefix("a"))', 'String'],
      ['@zod.custom(shape("a"))', 'z.object(shape("a"))', 'Json'],
      ['@zod.refine((v) => v !== `:)`)', '.refine((v) => v !== `:)`)', 'String'],
      ['@zod.refine((v) => ")" in seen(v))', '.refine((v) => ")" in seen(v))', 'String'],
    ])('while unquoted code stays code: %s', (annotation, expected, fieldType) => {
      expect(emit(annotation, { fieldType })).toBe(expected);
    });
  });

  // Nothing flags a mistake inside a comment, and all of these were understood before the fix
  describe('invalid JavaScript whose meaning is clear is still accepted', () => {
    it.each([
      [
        '@zod.regex(/^(application/json|text/plain)$/)',
        '.regex(/^(application\\/json|text\\/plain)$/)',
      ],
      ['@zod.regex(/^(\\d{4}/\\d{2})$/).max(7)', '.regex(/^(\\d{4}\\/\\d{2})$/).max(7)'],
      ['@zod.regex(/^https?://.+$/)', '.regex(/^https?:\\/\\/.+$/)'],
      ['@zod.regex(/^\\(\\d+/\\d+\\)$/)', '.regex(/^\\(\\d+\\/\\d+\\)$/)'],
      ['@zod.regex(/^[(]a/[a-z][)]$/).min(5)', '.regex(/^[(]a\\/[a-z][)]$/).min(5)'],
      [
        "@zod.min(1, 'Can't be empty').max(9, 'Can't be longer')",
        ".min(1, 'Can\\'t be empty').max(9, 'Can\\'t be longer')",
      ],
      [
        "@zod.min(1, 'Users' names are required').max(9, 'Too long')",
        ".min(1, 'Users\\' names are required').max(9, 'Too long')",
      ],
      ['@zod.min(1, "the "name" field").max(9)', '.min(1, \'the "name" field\').max(9)'],
      ['@zod.min(2, "oops).max(5)', ".min(2, '\"oops').max(5)"],
    ])('%s', (annotation, expected) => {
      expect(emit(annotation)).toBe(expected);
    });
  });

  describe('a BigInt field takes bigint arguments', () => {
    it.each(['min', 'max', 'gt', 'gte', 'lt', 'lte', 'default'])('@zod.%s(5)', (method) => {
      expect(emit(`@zod.${method}(5)`, { fieldType: 'BigInt' })).toBe(`.${method}(BigInt("5"))`);
    });

    it.each([
      ['@zod.min(-1, "too small")', '.min(BigInt("-1"), \'too small\')'],
      ['@zod.min(0n)', '.min(BigInt("0"))'],
      ['@zod.coerce().min(3)', 'z.coerce.bigint().min(BigInt("3"))'],
      // Int64's upper limit, which a JavaScript number would round up
      ['@zod.max(9223372036854775807)', '.max(BigInt("9223372036854775807"))'],
    ])('%s', (annotation, expected) => {
      expect(emit(annotation, { fieldType: 'BigInt' })).toBe(expected);
    });

    it('but the length of a BigInt list is a number', () => {
      expect(emit('@zod.min(1).max(5)', { fieldType: 'BigInt', isList: true })).toBe(
        '.min(1).max(5)',
      );
    });

    it('and other numeric fields keep number arguments', () => {
      expect(emit('@zod.min(0)', { fieldType: 'Int' })).toBe('.min(0)');
      expect(emit('@zod.max(1.5)', { fieldType: 'Float' })).toBe('.max(1.5)');
    });
  });

  describe('in generated schemas', () => {
    const REPO_ROOT = join(__dirname, '..');
    const root = join(REPO_ROOT, `test-env-issue-420-${process.pid}`);

    type Schema = {
      safeParse: (value: unknown) => {
        success: boolean;
        error?: { issues: Array<{ path: PropertyKey[]; message: string }> };
      };
    };

    const load = async (file: string, exportName: string) =>
      ((await import(join(root, file))) as Record<string, Schema>)[exportName];

    beforeAll(() => {
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'config.json'), JSON.stringify({ pureModels: true }));
      writeFileSync(
        join(root, 'json-schema.config.json'),
        JSON.stringify({
          pureModels: true,
          jsonSchemaCompatible: true,
          jsonSchemaOptions: { bigIntFormat: 'number' },
        }),
      );
      // The first four annotated fields are the reporter's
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

generator zodJsonSchema {
  provider = "node ./lib/generator.js"
  output   = "./generated-json"
  config   = "./json-schema.config.json"
}

model T {
  id  Int    @id
  /// @zod.regex(/[)]/i)
  r2  String
  /// @zod.regex(/a,b/, "letters a,b")
  a6  String
  /// @zod.includes(").max(1")
  a10 String
  /// @zod.min(0)
  b1  BigInt
  /// @zod.min(1, "name(s) required")
  s1  String
  /// @zod.import(["import { z as base } from 'zod'"]).custom.use(base.string().regex(/[)]/i))
  c1  String
}
`,
      );
      prismaGenerateSync(join(root, 'schema.prisma'), REPO_ROOT);
    }, GENERATION_TIMEOUT);

    afterAll(() => {
      rmSync(root, { recursive: true, force: true });
    });

    const valid = { id: 1, r2: 'a)', a6: 'a,b', a10: 'x).max(1', b1: 0n, s1: 'x', c1: ')' };

    /** What `schema` says about one field when the others are valid, if it objects to it. */
    const messageFor = (schema: Schema, field: string, value: unknown) =>
      schema
        .safeParse({ ...valid, [field]: value })
        .error?.issues.find((issue) => issue.path[0] === field)?.message;

    it.each([
      ['schemas/objects/TCreateInput.schema.ts', 'TCreateInputObjectSchema'],
      ['schemas/variants/pure/T.pure.ts', 'TModelSchema'],
      ['schemas/variants/input/T.input.ts', 'TInputSchema'],
      ['schemas/models/T.schema.ts', 'TSchema'],
    ])('%s enforces every annotation', async (file, exportName) => {
      const schema = await load(join('generated', file), exportName);

      expect(schema.safeParse(valid).error?.issues ?? []).toEqual([]);
      expect(messageFor(schema, 'r2', 'a')).toBeDefined();
      expect(messageFor(schema, 'a6', 'ab')).toBe('letters a,b');
      expect(messageFor(schema, 'a10', 'x')).toBeDefined();
      expect(messageFor(schema, 'b1', -1n)).toBeDefined();
      expect(messageFor(schema, 's1', '')).toBe('name(s) required');
    });

    // The variants are not listed because they never apply custom.use()
    it.each([
      ['schemas/objects/TCreateInput.schema.ts', 'TCreateInputObjectSchema'],
      ['schemas/models/T.schema.ts', 'TSchema'],
    ])('%s keeps the whole custom.use() argument', async (file, exportName) => {
      const schema = await load(join('generated', file), exportName);

      expect(messageFor(schema, 'c1', ')')).toBeUndefined();
      expect(messageFor(schema, 'c1', 'x')).toBeDefined();
    });

    it('keeps number bounds where jsonSchemaCompatible emits a BigInt as a number', async () => {
      const schema = await load('generated-json/schemas/models/T.schema.ts', 'TSchema');

      expect(schema.safeParse({ ...valid, b1: 0 }).success).toBe(true);
      expect(schema.safeParse({ ...valid, b1: -1 }).success).toBe(false);
    });

    it(
      'type-checks',
      () => {
        writeFileSync(
          join(root, 'tsconfig.json'),
          JSON.stringify({
            compilerOptions: {
              // Below ES2020 on purpose: a `0n` literal would be an error here
              target: 'es2019',
              lib: ['es2022'],
              module: 'preserve',
              moduleResolution: 'bundler',
              strict: true,
              skipLibCheck: true,
              noEmit: true,
              types: ['node'],
              typeRoots: [join(REPO_ROOT, 'node_modules', '@types')],
            },
            include: ['generated/**/*.ts', 'generated-json/schemas/models/*.ts'],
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
});
