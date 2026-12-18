import { refToName } from './oasUtils.js';

export type Construct = 'const' | 'enum';

const isValidObject = (obj: unknown): obj is Record<string, unknown> =>
  obj !== null && typeof obj === 'object' && !Array.isArray(obj);

function normalizeConstraintValues(values: string | string[]): string[] {
  const normalized = Array.isArray(values) ? values : [values];
  return [...new Set(normalized.filter(value => typeof value === 'string' && value.length > 0))];
}

function enumCoversValues(enumValues: unknown, values: string[]): boolean {
  return Array.isArray(enumValues) && values.every(value => enumValues.includes(value));
}

/**
 * The constraint keyword an OpenAPI version supports: `const` for OpenAPI 3.1.x,
 * `enum` otherwise (`const` is not part of the OpenAPI 3.0 Schema Object).
 */
export function constructForOpenApiVersion(oasVersion: string | undefined): Construct {
  return oasVersion?.match(/^3\.1\./) ? 'const' : 'enum';
}

/**
 * Create a schema constraint fragment with const or enum.
 */
export function createConstConstraint(
  propName: string,
  values: string | string[],
  construct: Construct = 'const',
  propertyType?: string
): Record<string, unknown> {
  const normalizedValues = normalizeConstraintValues(values);
  const typeEntry = propertyType ? { type: propertyType } : {};

  if (normalizedValues.length !== 1 || construct === 'enum') {
    return {
      type: 'object',
      properties: { [propName]: { ...typeEntry, enum: normalizedValues } }
    };
  }

  return {
    type: 'object',
    properties: { [propName]: { ...typeEntry, const: normalizedValues[0] } }
  };
}

/**
 * Check if a schema already has a const or enum constraint for a property/value.
 */
export function hasConstOrEnumConstraint(
  schema: Record<string, unknown>,
  propName: string,
  values: string | string[]
): boolean {
  const normalizedValues = normalizeConstraintValues(values);

  if (!isValidObject(schema) || !Array.isArray(schema.allOf)) {
    return false;
  }

  return (schema.allOf as unknown[]).some(item => {
    if (!isValidObject(item) || !isValidObject(item.properties)) {
      return false;
    }

    const propSchema = item.properties[propName];
    if (!isValidObject(propSchema)) {
      return false;
    }

    if (normalizedValues.length === 1 && propSchema.const === normalizedValues[0]) {
      return true;
    }

    if (enumCoversValues(propSchema.enum, normalizedValues)) {
      return true;
    }

    return false;
  });
}

export function hasConstraintInProperties(
  schema: Record<string, unknown>,
  propName: string,
  values: string | string[]
): boolean {
  const normalizedValues = normalizeConstraintValues(values);

  if (!isValidObject(schema.properties)) {
    return false;
  }

  const propSchema = schema.properties[propName];
  if (!isValidObject(propSchema)) {
    return false;
  }

  if (normalizedValues.length === 1 && propSchema.const === normalizedValues[0]) {
    return true;
  }

  if (enumCoversValues(propSchema.enum, normalizedValues)) {
    return true;
  }

  return false;
}

export function hasConstraintInOneOfEntry(
  entry: unknown,
  propName: string,
  values: string | string[]
): boolean {
  if (!isValidObject(entry)) {
    return false;
  }

  if (hasConstraintInProperties(entry, propName, values)) {
    return true;
  }

  if (!Array.isArray(entry.allOf)) {
    return false;
  }

  return (entry.allOf as unknown[]).some(item => isValidObject(item) && hasConstraintInProperties(item, propName, values));
}

export function isSchemaReference(obj: unknown): obj is { $ref: string } {
  return isValidObject(obj) && typeof obj.$ref === 'string';
}

export function oneOfEntryTargetsRef(entry: unknown, ref: string): boolean {
  if (isSchemaReference(entry)) {
    return entry.$ref === ref;
  }

  if (!isValidObject(entry) || !Array.isArray(entry.allOf)) {
    return false;
  }

  return (entry.allOf as unknown[]).some(item => isSchemaReference(item) && item.$ref === ref);
}

function schemaForRef(schemas: Record<string, unknown>, ref: string): Record<string, unknown> | undefined {
  const match = ref.match(/^#\/components\/schemas\/([^#/]+)$/);
  const schema = match ? schemas[decodeURIComponent(match[1])] : undefined;
  return isValidObject(schema) ? schema : undefined;
}

/** The `$ref` a oneOf entry points to: a bare `$ref`, or the `$ref` inside an `allOf` wrapper. */
function oneOfEntryRef(entry: unknown): string | undefined {
  if (isSchemaReference(entry)) {
    return entry.$ref;
  }
  if (!isValidObject(entry) || !Array.isArray(entry.allOf)) {
    return undefined;
  }
  return (entry.allOf as unknown[]).find(isSchemaReference)?.$ref;
}

/**
 * Whether `ref` points to a `oneOf` union discriminating on `propertyName`, other than `owner`
 * (the union whose mapping is being processed). Such a nested union owns the discriminator
 * values it maps: its own branches carry their constraints, so a union that has it as a
 * branch, or maps a value to it, must not constrain it again.
 */
export function isNestedUnion(schemas: Record<string, unknown>, ref: string, propertyName: string, owner?: unknown): boolean {
  const schema = schemaForRef(schemas, ref);
  return Boolean(
    schema &&
    schema !== owner &&
    Array.isArray(schema.oneOf) &&
    isValidObject(schema.discriminator) &&
    schema.discriminator.propertyName === propertyName
  );
}

/**
 * Whether the mapping value `value` -> `ref` is admitted through a nested union (see
 * `isNestedUnion`) that is one of `oneOfEntries`: one whose own mapping maps `value` to the same
 * `ref`, so its own constraints admit that value, or that has no entry for `value` but admits it
 * the same way through one of its own nested unions. `mappingOf` gives, by schema name, the
 * mapping a nested union is constrained to admit, or `undefined` for a union that won't be
 * constrained (excluded, or without a mapping). Such a union covers nothing: the value needs its
 * own branch.
 */
export function isCoveredByNestedUnion(
  schemas: Record<string, unknown>,
  oneOfEntries: unknown[],
  value: string,
  ref: string,
  propertyName: string,
  owner: unknown,
  mappingOf: (unionName: string) => Record<string, string> | undefined,
  visited: Set<string> = new Set()
): boolean {
  return oneOfEntries.some(entry => {
    const entryRef = oneOfEntryRef(entry);
    const unionName = entryRef ? refToName(entryRef) : undefined;
    if (!entryRef || !unionName || visited.has(unionName) || !isNestedUnion(schemas, entryRef, propertyName, owner)) {
      return false;
    }
    visited.add(unionName);

    const mapping = mappingOf(unionName);
    if (!mapping) {
      return false;
    }
    if (Object.hasOwn(mapping, value)) {
      return mapping[value] === ref;
    }
    const nestedEntries = schemaForRef(schemas, entryRef)!.oneOf as unknown[];
    return isCoveredByNestedUnion(schemas, nestedEntries, value, ref, propertyName, owner, mappingOf, visited);
  });
}
