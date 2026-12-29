import { DMMF } from '@prisma/generator-helper';
import {
  FieldCommentContext,
  findBalancedParentheses,
  inferZodTypeFromValue,
  mapAnnotationsToZodSchema,
  parseZodAnnotations,
} from '../parsers/zod-comments';
import { resolveZodVersion } from '../utils/coercion';
import { logger } from '../utils/logger';

/**
 * Fields of the array-based variants, `"variants": [{ "name": "input" }]`.
 *
 * A `@zod` rule is emitted there as it was written, so that every method of the field's type can
 * be used. Only what Zod has no such method for goes through the mapper of the other schemas.
 */

/** A link of a method chain: `.min(1)`, with the method `min` */
interface ChainLink {
  method: string;
  text: string;
  /** Position behind the link */
  end: number;
}

/** Rules that stand for a type of their own, or that name the field's type and mean nothing */
const TYPE_RULE =
  /^(coerce|enum|json|hash|hex|hostname|httpUrl|isoDate|isoDatetime|isoDuration|isoTime|string|number|boolean|bigint)$/;

/** Rules that Zod 3 has no method for */
const ZOD_4_RULE = /^(cidrv4|cidrv6|guid|ipv4|ipv6|meta)$/;

/** Rules about the value of a field, which fields of these types are not always emitted as */
const VALUE_RULE =
  /^(min|max|gt|gte|lt|lte|positive|negative|nonnegative|nonpositive|default|catch)$/;
const VALUE_TYPE = /^(BigInt|DateTime|Decimal)$/;

/** Rules that don't look at the value, and so may stay behind `.optional()` */
const WRAPPER = /^(default|prefault|catch|optional|nullable|nullish|describe|meta|brand|readonly)$/;

const isCustom = ({ method }: ChainLink) => method === 'custom' || method === 'custom.use';

/** Read the chain that `text` continues with at `start` */
function readChain(text: string, start: number): ChainLink[] {
  const call = /\s*\.\s*(custom\s*\.\s*use|\w+)\s*(?:<[^()]*>)?\s*\(/y;
  const property = /\s*\.(\w+)/y;
  const links: ChainLink[] = [];

  for (let position = start; ; ) {
    call.lastIndex = property.lastIndex = position;
    const called = call.exec(text);
    const match = called ?? property.exec(text);
    if (!match) return links;

    const end = called ? findBalancedParentheses(text, call.lastIndex) + 1 : property.lastIndex;
    if (end === 0) return links; // The parenthesis is never closed

    const method = match[1].replace(/\s/g, '');
    links.push({ method, text: text.slice(position, end).trim(), end });
    position = end;
  }
}

/** Read the rules of a comment. Every `@zod` starts a chain, and any other text is skipped. */
function readRules(comment: string): ChainLink[] {
  const rules: ChainLink[] = [];
  const marker = /@zod(?=\s*\.)/gi;
  while (marker.exec(comment)) {
    const chain = readChain(comment, marker.lastIndex);
    rules.push(...chain);
    marker.lastIndex = chain[chain.length - 1]?.end ?? marker.lastIndex;
  }
  // `@zod.email` is short for `@zod.email()`
  return rules.map((rule) =>
    rule.text.endsWith(')') ? rule : { ...rule, text: `${rule.text}()` },
  );
}

/** Read an expression such as `z.string().min(1)`, or return null if it isn't a plain chain */
function readSchema(schema: string): { start: number; links: ChainLink[] } | null {
  const start = schema.startsWith('(')
    ? findBalancedParentheses(schema, 1) + 1
    : (/^[A-Za-z_$][\w$]*/.exec(schema)?.[0].length ?? 0);
  const links = readChain(schema, start);
  const end = links[links.length - 1]?.end ?? start;
  return start > 0 && end === schema.length ? { start, links } : null;
}

/** The schema that `@zod.custom.use(schema)` or `@zod.custom(example)` replaces a field's own with */
function toCustomSchema({ method, text }: ChainLink): string {
  const argument = text.slice(text.indexOf('(') + 1, -1).trim();
  if (method === 'custom' && /^[{[]/.test(argument)) {
    try {
      return inferZodTypeFromValue(JSON.parse(argument));
    } catch {
      return argument.startsWith('{') ? `z.object(${argument})` : `z.array(${argument})`;
    }
  }
  return !argument || readSchema(argument) ? argument : `(${argument})`;
}

/**
 * Add `.optional()` behind the last rule that looks at the value: such a rule doesn't exist on an
 * optional schema, while a default has to stay outside to still apply to a missing value.
 */
function makeOptional(schema: string): string {
  const chain = readSchema(schema);
  if (!chain) return `(${schema}).optional()`;

  const lastRule = chain.links.reverse().find(({ method }) => !WRAPPER.test(method));
  const position = lastRule?.end ?? chain.start;
  return `${schema.slice(0, position)}.optional()${schema.slice(position)}`;
}

/** Build the schema of one field from its type and its `@zod` rules */
export function buildArrayVariantField({
  field,
  modelName,
  baseSchema,
  annotations,
  isOptional,
  zodVersion,
}: {
  field: DMMF.Field;
  modelName: string;
  /** The field's schema without any rules */
  baseSchema: string;
  /** Texts with `@zod` rules, in the order in which they apply */
  annotations: string[];
  isOptional: boolean;
  zodVersion: 'auto' | 'v3' | 'v4';
}): string {
  const context: FieldCommentContext = {
    modelName,
    fieldName: field.name,
    fieldType: field.type,
    comment: '',
    isOptional: !field.isRequired,
    isList: field.isList,
    baseSchema,
  };
  const isOwnType = /^z\.(coerce\.)?(bigint|date|number)\(/.test(baseSchema);

  let schema = baseSchema;
  let chain = '';

  // A custom schema stands for the whole field, so only the rest of its own annotation is used
  const sources = annotations.map(readRules);
  for (const rule of sources.find((rules) => rules.some(isCustom)) ?? sources.flat()) {
    const { method, text } = rule;

    // The imports of a field are added to the file
    if (method === 'import') continue;

    if (isCustom(rule)) {
      schema = toCustomSchema(rule) || schema;
      chain = '';
      continue;
    }

    const isValueRule = VALUE_RULE.test(method) && VALUE_TYPE.test(field.type);
    const isTypeRule =
      TYPE_RULE.test(method) || (ZOD_4_RULE.test(method) && resolveZodVersion(zodVersion) === 'v3');
    if (!isValueRule && !isTypeRule) {
      chain += text;
      continue;
    }

    const parsed = parseZodAnnotations(`@zod${text}`, context);
    const mapped = mapAnnotationsToZodSchema(parsed.annotations, context, zodVersion);
    const errors = [...parsed.parseErrors, ...mapped.errors];
    if (errors.length > 0 && isValueRule && isOwnType) {
      // Zod has the method, even if the mapper doesn't know it for this type
      chain += text;
    } else if (errors.length > 0) {
      logger.warn(
        `[prisma-zod-generator] Skipping @zod${text} for ${modelName}.${field.name}: ${errors.join('; ')}`,
      );
    } else if (mapped.schemaChain && !mapped.schemaChain.startsWith('.')) {
      schema = mapped.schemaChain;
    } else {
      chain += mapped.schemaChain;
    }
  }

  return isOptional ? makeOptional(schema + chain) : schema + chain;
}
