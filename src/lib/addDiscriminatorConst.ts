/**
 * Add const/enum constraints to oneOf children based on discriminator mappings.
 *
 * This module provides both a standalone CLI action and shared helpers
 * used by allOfToOneOfJsonPath.ts for the allOf→oneOf discriminator patterns.
 */

import { getOpenApiVersion, upgradeToOas31, getAncestors } from './oasUtils.js';
import { addConstraintsToOneOfBranches } from './addDiscriminatorConst.oneOfBranchesStrategy.js';
import { addConstraintsToChildren } from './addDiscriminatorConst.childrenStrategy.js';
import { constructForOpenApiVersion, createConstConstraint, hasConstOrEnumConstraint, type Construct } from './discriminatorConstraintUtils.js';
import type {
  AddDiscriminatorConstOptions,
  AddDiscriminatorConstResult,
  ConstMode,
  ConstPlacement,
  DiscriminatorContext,
  DiscriminatorMappingTarget,
} from './addDiscriminatorConst.types.js';

export type {
  AddDiscriminatorConstOptions,
  AddDiscriminatorConstResult,
  ConstMode,
  ConstPlacement,
  Construct,
};

export { createConstConstraint, hasConstOrEnumConstraint };

// Type guards

const isValidObject = (obj: unknown): obj is Record<string, unknown> =>
  obj !== null && typeof obj === 'object' && !Array.isArray(obj);

function resolveConstruct(
  doc: Record<string, unknown>,
  mode: ConstMode,
  forceUplift: boolean,
  result: AddDiscriminatorConstResult,
  onWarning?: (message: string) => void
): Construct {
  const oldVersion = getOpenApiVersion(doc);

  if ((mode === 'adapt' || forceUplift) && mode !== 'enum') {
    const oldVersion = getOpenApiVersion(doc);
    upgradeToOas31(doc);
    const newVersion = getOpenApiVersion(doc);
    if (oldVersion !== newVersion) {
      result.versionUpgraded = true;
    }
  }

  const supportsConst = constructForOpenApiVersion(getOpenApiVersion(doc)) === 'const';

  if (mode === 'enum') {
    return 'enum';
  }

  if (mode === 'adapt') {
    return 'const';
  }

  if (mode === 'auto') {
    return supportsConst ? 'const' : 'enum';
  }

  if (supportsConst) {
    return 'const';
  }

  if (oldVersion && !forceUplift) {
    onWarning?.(`mode='const' requested for OpenAPI ${oldVersion}; using enum because const is only emitted for OpenAPI 3.1.x unless forceUplift is enabled.`);
  }

  return 'enum';
}

function groupDiscriminatorMapping(mapping: Record<string, string>): DiscriminatorMappingTarget[] {
  const grouped = new Map<string, string[]>();

  for (const [discriminatorValue, ref] of Object.entries(mapping)) {
    if (typeof ref !== 'string') {
      continue;
    }

    const values = grouped.get(ref) ?? [];
    values.push(discriminatorValue);
    grouped.set(ref, values);
  }

  return [...grouped.entries()].map(([ref, values]) => ({
    ref,
    values: [...new Set(values)],
  }));
}

/**
 * Pre-compute all transitive `allOf` ancestors for every schema in one pass.
 * Uses the existing `getAncestors` utility, keyed by schema name.
 */
function buildAncestorIndex(schemas: Record<string, unknown>): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const name of Object.keys(schemas)) {
    index.set(name, getAncestors(name, schemas));
  }
  return index;
}

/**
 * Resolve the JSON Schema `type` of a discriminator property by checking the schema
 * itself and then iterating its pre-computed ancestor set (BFS order).
 *
 * For each candidate schema:
 * 1. `schema.properties[propertyName].type`
 * 2. Inline `allOf` member `properties[propertyName].type`
 */
function resolveDiscriminatorPropertyType(
  schemas: Record<string, unknown>,
  ancestorIndex: Map<string, Set<string>>,
  schemaName: string,
  schema: Record<string, unknown>,
  propertyName: string
): string | undefined {
  const checkSchema = (s: Record<string, unknown>): string | undefined => {
    if (isValidObject(s.properties)) {
      const propSchema = s.properties[propertyName];
      if (isValidObject(propSchema) && typeof propSchema.type === 'string') {
        return propSchema.type;
      }
    }
    if (Array.isArray(s.allOf)) {
      for (const member of s.allOf) {
        if (isValidObject(member) && isValidObject(member.properties)) {
          const propSchema = member.properties[propertyName];
          if (isValidObject(propSchema) && typeof propSchema.type === 'string') {
            return propSchema.type;
          }
        }
      }
    }
    return undefined;
  };

  const direct = checkSchema(schema);
  if (direct !== undefined) return direct;

  for (const ancestorName of ancestorIndex.get(schemaName) ?? []) {
    const ancestor = schemas[ancestorName];
    if (!isValidObject(ancestor)) continue;
    const found = checkSchema(ancestor);
    if (found !== undefined) return found;
  }

  return undefined;
}

function createDiscriminatorContext(
  schemas: Record<string, unknown>,
  ancestorIndex: Map<string, Set<string>>,
  schemaName: string,
  schema: Record<string, unknown>,
  propertyName: string,
  mapping: Record<string, string>,
  mappingTargets: DiscriminatorMappingTarget[],
  construct: Construct,
  compatibilityMode: boolean,
  nestedUnionMapping: DiscriminatorContext['nestedUnionMapping'],
  result: AddDiscriminatorConstResult
): DiscriminatorContext {
  return {
    schemas,
    schema,
    propertyName,
    discriminatorPropertyType: resolveDiscriminatorPropertyType(schemas, ancestorIndex, schemaName, schema, propertyName),
    mapping,
    mappingTargets,
    construct,
    compatibilityMode,
    nestedUnionMapping,
    result,
  };
}

// Main function

/**
 * Add const/enum constraints to oneOf children based on discriminator mappings.
 * 
 * Targets schemas with oneOf + discriminator.mapping. For each mapped child:
 * - Groups discriminator values by target $ref
 * - Skips if the child already has the constraint
 * - Adds one constraint fragment per target branch or child schema
 * 
 * Mode behavior:
 * - 'auto' (default): examines doc.openapi version; OAS 3.0.x → enum, OAS 3.1.x → const
 * - 'const': emit const only on OAS 3.1.x; otherwise fall back to enum unless `forceUplift` is enabled
 * - 'enum': explicitly use enum
 * - 'adapt': use const and upgrade doc.openapi to 3.1.0 (no-op if already ≥ 3.1)
 * - multi-value mappings always use enum, regardless of mode
 * 
 * @param doc - The OpenAPI document (will be modified in-place)
 * @param opts - Optional configuration
 * @returns Result summary
 */
export function addDiscriminatorConst(
  doc: any,
  opts: AddDiscriminatorConstOptions = {}
): AddDiscriminatorConstResult {
  return applyDiscriminatorConst(doc, opts, []);
}

/**
 * Internal: `addDiscriminatorConst` for allOfToOneOf, not part of the public API (src/index.ts
 * does not re-export it). `constrainedUnions` are the wrappers allOfToOneOf has constrained:
 * skipped like `opts.exclude`, but still relied on to admit the values they map.
 */
export function applyDiscriminatorConst(
  doc: unknown,
  opts: AddDiscriminatorConstOptions,
  constrainedUnions: string[]
): AddDiscriminatorConstResult {
  const result: AddDiscriminatorConstResult = {
    schemasUpdated: 0,
    constAdded: 0,
    versionUpgraded: false,
  };

  if (!isValidObject(doc) || !isValidObject(doc.components) || !isValidObject(doc.components.schemas)) {
    return result;
  }

  const schemas = doc.components.schemas as Record<string, unknown>;
  const mode: ConstMode = opts.mode ?? 'auto';
  const placement: ConstPlacement = opts.placement ?? 'oneOf-branches';
  const compatibilityMode = opts.compatibilityMode ?? false;
  const forceUplift = opts.forceUplift ?? false;
  const exclude = new Set(opts.exclude ?? []);
  const skip = new Set([...exclude, ...constrainedUnions]);
  const construct = resolveConstruct(doc as Record<string, unknown>, mode, forceUplift, result, opts.onWarning);
  const parentIndex = buildAncestorIndex(schemas);
  // An excluded union is left unconstrained, so it can't be relied on to admit what it maps
  const nestedUnionMapping = (unionName: string): Record<string, string> | undefined => {
    const union = schemas[unionName];
    if (exclude.has(unionName) || !isValidObject(union) || !isValidObject(union.discriminator)) return undefined;
    const mapping = union.discriminator.mapping;
    return isValidObject(mapping) ? mapping as Record<string, string> : undefined;
  };

  // Process schemas with oneOf + discriminator.mapping
  for (const [schemaName, schema] of Object.entries(schemas)) {
    if (!isValidObject(schema) || skip.has(schemaName)) continue;

    // Only target schemas with oneOf + discriminator.mapping
    if (!Array.isArray(schema.oneOf) || !isValidObject(schema.discriminator)) continue;

    const discriminator = schema.discriminator as Record<string, unknown>;
    const propertyName = discriminator.propertyName as string;
    const mapping = discriminator.mapping as Record<string, string>;
    
    if (!propertyName || !isValidObject(mapping)) continue;

    const mappingTargets = groupDiscriminatorMapping(mapping);
    if (mappingTargets.length === 0) continue;

    const ctx = createDiscriminatorContext(
      schemas,
      parentIndex,
      schemaName,
      schema,
      propertyName,
      mapping,
      mappingTargets,
      construct,
      compatibilityMode,
      nestedUnionMapping,
      result
    );

    const schemaUpdated = placement === 'children'
      ? addConstraintsToChildren(ctx)
      : addConstraintsToOneOfBranches(ctx);

    if (schemaUpdated) {
      result.schemasUpdated++;
    }
  }

  return result;
}
