import { JSONPath } from 'jsonpath-plus';
import { AllOfToOneOfOptions } from './allOfToOneOfInterface.js';
import { refToName, buildInheritanceGraph, getDescendants, getAncestors, getOpenApiVersion } from './oasUtils.js';
import { applyDiscriminatorConst } from './addDiscriminatorConst.js';
import { constructForOpenApiVersion, createConstConstraint, hasConstOrEnumConstraint, isCoveredByNestedUnion, type Construct } from './discriminatorConstraintUtils.js';

/**
 * Third implementation of allOfToOneOf using JSONPath library.
 * 
 * This implementation focuses on using JSONPath queries for:
 * - Finding all allOf relationships
 * - Locating references to schemas
 * - Replacing references throughout the document
 * 
 * Algorithm:
 * 1. Find discriminator parents (schemas with discriminator.mapping with >1 entry)
 * 2. Build inheritance graph using JSONPath to find allOf relationships
 * 3. For each discriminator parent:
 *    - Find all references using JSONPath
 *    - Check if referenced outside composition contexts
 *    - If yes, create polymorphic wrapper
 * 4. Rewire references using JSONPath
 * 5. Remove discriminators from parents
 * 6. Optionally add discriminator constraints (const on OAS 3.1.x, enum otherwise),
 *    on the wrappers' oneOf branches or on the mapped children
 * 7. Handle nested hierarchies (chain wrappers)
 */

// Type definitions
interface SchemaReference {
  $ref: string;
}

interface DiscriminatorObject {
  propertyName: string;
  mapping: Record<string, string>;
}

interface SchemaObject {
  type?: string;
  properties?: Record<string, unknown>;
  allOf?: Array<SchemaReference | SchemaObject>;
  oneOf?: Array<SchemaReference | SchemaObject>;
  anyOf?: Array<SchemaReference | SchemaObject>;
  discriminator?: Partial<DiscriminatorObject>;
  [key: string]: unknown;
}

interface ComponentsObject {
  schemas?: Record<string, SchemaObject>;
  requestBodies?: Record<string, unknown>;
  responses?: Record<string, unknown>;
  parameters?: Record<string, unknown>;
  callbacks?: Record<string, unknown>;
  links?: Record<string, unknown>;
  headers?: Record<string, unknown>;
}

interface OpenAPIDocument {
  openapi?: string;
  components?: ComponentsObject;
  paths?: Record<string, unknown>;
  webhooks?: Record<string, unknown>;
  [key: string]: unknown;
}

interface DiscriminatorInfo {
  propertyName: string;
  mapping: Record<string, string>;
}

interface WrapperInfo {
  wrapperName: string;
  childNames: string[];
  /** The parent's mapping, before children placement points its self-reference at <Base>OneOf. */
  mapping: Record<string, string>;
}

interface JSONPathResult {
  path: string;
  value: unknown;
  parent: Record<string, unknown>;
  parentProperty: string;
}

interface ChildValidationResult {
  validChildren: string[];
  warnings: string[];
}

// Type guard helpers to reduce repetition
const isValidObject = (obj: unknown): obj is Record<string, unknown> =>
  obj !== null && typeof obj === 'object' && !Array.isArray(obj);

const hasDiscriminator = (schema: unknown): schema is SchemaObject & { discriminator: DiscriminatorObject } =>
  isValidObject(schema) &&
  isValidObject(schema.discriminator) &&
  typeof schema.discriminator.propertyName === 'string' &&
  isValidObject(schema.discriminator.mapping);

const isSchemaReference = (obj: unknown): obj is SchemaReference =>
  isValidObject(obj) && typeof obj.$ref === 'string';

/**
 * Find all schemas with discriminators.
 * Only consider schemas with >1 mapping entry (actual polymorphic schemas).
 * Exclude schemas that are already oneOf wrappers.
 */
function findDiscriminatorParents(schemas: Record<string, SchemaObject>): Map<string, DiscriminatorInfo> {
  const parents = new Map<string, DiscriminatorInfo>();

  if (!isValidObject(schemas)) return parents;

  for (const [name, schema] of Object.entries(schemas)) {
    // Skip invalid schemas or existing oneOf wrappers
    if (!hasDiscriminator(schema) || Array.isArray(schema.oneOf)) continue;

    const { propertyName, mapping } = schema.discriminator;
    const mappingKeys = Object.keys(mapping);

    // Include schemas with >1 mapping entry OR self-referencing single entry
    const isSelfReferencing = mappingKeys.length === 1 &&
      Object.values(mapping).some((ref) => refToName(ref) === name);

    if (mappingKeys.length > 1 || isSelfReferencing) {
      parents.set(name, { propertyName, mapping: { ...mapping } });
    }
  }

  return parents;
}

/**
 * Check if a schema is referenced outside of allOf contexts (inheritance).
 * References in oneOf/anyOf are considered polymorphic usage and should get wrappers.
 * Uses JSONPath to find all references and filters by context.
 */
function isReferencedOutsideComposition(
  schemaName: string,
  doc: OpenAPIDocument
): boolean {
  const schemaRef = `#/components/schemas/${schemaName}`;

  const allRefs = JSONPath({
    path: '$..$ref',
    json: doc,
    resultType: 'all'
  }) as JSONPathResult[];

  for (const refResult of allRefs) {
    if (refResult.value !== schemaRef) continue;

    const pathParts = refResult.path
      .replace(/\['/g, '.')
      .replace(/'\]/g, '')
      .replace(/\[/g, '.')
      .replace(/\]/g, '')
      .split('.')
      .filter(Boolean);

    const refIndex = pathParts.lastIndexOf('$ref');

    // Direct inheritance ref shape: ...allOf.<index>.$ref
    // We intentionally treat only allOf array entries as composition metadata.
    const isDirectCompositionRef =
      refIndex >= 2 &&
      pathParts[refIndex - 2] === 'allOf' &&
      /^\d+$/.test(pathParts[refIndex - 1] ?? '');

    // Discriminator mapping ref shape: ...discriminator.mapping.<key>
    const discriminatorIndex = pathParts.lastIndexOf('discriminator');
    const mappingIndex = pathParts.lastIndexOf('mapping');
    const isDiscriminatorMappingRef = discriminatorIndex !== -1 &&
      mappingIndex === discriminatorIndex + 1 &&
      refIndex >= mappingIndex + 1;

    // Skip if direct composition ref (inheritance/composition entry) or discriminator mapping metadata
    // Keep nested refs inside composed schemas, e.g. allOf[1].properties.value.$ref
    if (isDirectCompositionRef || isDiscriminatorMappingRef) continue;

    return true;
  }

  return false;
}

/**
 * Validate and get children for a parent.
 * Returns valid inheriting children separately from all mapped children.
 */
function validateAndGetChildren(
  parentName: string,
  mapping: Record<string, string>,
  schemas: Record<string, SchemaObject>,
  inheritanceGraph: Map<string, Set<string>>
): ChildValidationResult {
  const validChildren: string[] = [];
  const warnings: string[] = [];
  const descendants = getDescendants(parentName, inheritanceGraph);

  for (const [discriminatorValue, ref] of Object.entries(mapping)) {
    const childName = refToName(ref);

    if (!childName) {
      warnings.push(`Invalid reference in discriminator mapping for "${parentName}": ${ref}`);
      continue;
    }

    if (!schemas[childName]) {
      warnings.push(`Schema "${childName}" referenced in "${parentName}" discriminator mapping does not exist`);
      continue;
    }

    // Check if child inherits from parent (including self-reference)
    const inheritsFromParent = descendants.has(childName) || childName === parentName;

    if (inheritsFromParent) {
      // Several discriminator values may map to the same schema: it is still one branch
      if (!validChildren.includes(childName)) {
        validChildren.push(childName);
      }
    } else {
      warnings.push(
        `Schema "${childName}" in discriminator mapping does not inherit from "${parentName}". ` +
        `It will be kept in the mapping but not in oneOf.`
      );
    }
  }

  return { validChildren, warnings };
}

/**
 * Create polymorphic wrappers for parents that are referenced.
 * This is the new type that is oneOf of the valid children. The original parent schema is kept as-is (without discriminator)
 */
function isEligibleForWrapper(
  parentName: string,
  validChildren: string[],
  doc: OpenAPIDocument,
  opts: AllOfToOneOfOptions
): boolean {
  if (!isReferencedOutsideComposition(parentName, doc)) return false;
  if (validChildren.length === 0) return false;
  if (validChildren.length === 1 &&
    (opts.ignoreSingleSpecialization || validChildren[0] === parentName)) return false;
  return true;
}

function createPolymorphicWrappers(
  schemas: Record<string, SchemaObject>,
  discriminatorParents: Map<string, DiscriminatorInfo>,
  inheritanceGraph: Map<string, Set<string>>,
  doc: OpenAPIDocument,
  opts: AllOfToOneOfOptions,
  construct: Construct
): Map<string, WrapperInfo> {
  const wrappers = new Map<string, WrapperInfo>();
  const allWarnings: string[] = [];

  // Pass 1: validate children and determine initial wrapper eligibility
  const schemasGettingWrappers = new Set<string>();
  const validatedParents = new Map<string, ChildValidationResult>();

  for (const [parentName, discInfo] of discriminatorParents.entries()) {
    const result = validateAndGetChildren(parentName, discInfo.mapping, schemas, inheritanceGraph);
    validatedParents.set(parentName, result);

    if (isEligibleForWrapper(parentName, result.validChildren, doc, opts)) {
      schemasGettingWrappers.add(parentName);
    }
  }

  // Pass 2: create wrappers for eligible parents.
  // Re-check eligibility for initially-ineligible schemas since prior wrapper
  // creation may add new $refs that make them referenced outside composition.
  for (const [parentName, discInfo] of discriminatorParents.entries()) {
    const { validChildren, warnings } = validatedParents.get(parentName)!;
    allWarnings.push(...warnings);

    if (!schemasGettingWrappers.has(parentName)) {
      if (!isEligibleForWrapper(parentName, validChildren, doc, opts)) continue;
      schemasGettingWrappers.add(parentName);
    }

    // When mergeNestedOneOf is enabled, include only children whose
    // ancestry path to this parent has no intermediate with its own wrapper.
    let childrenForWrapper = validChildren;
    if (opts.mergeNestedOneOf) {
      const included = new Set<string>();
      included.add(parentName); // Always include self-reference if present
      const descendants = getDescendants(parentName, inheritanceGraph);

      for (const childName of validChildren) {
        if (childName === parentName) continue;
        const ancestors = getAncestors(childName, schemas);
        // Only consider intermediates that are between parent and child
        // (must be both a descendant of parent and an ancestor of child)
        const hasIntermediateWrapper = [...ancestors].some(a =>
          a !== parentName && descendants.has(a) && schemasGettingWrappers.has(a)
        );
        if (!hasIntermediateWrapper) {
          included.add(childName);
        }
      }
      childrenForWrapper = validChildren.filter(name => included.has(name));
    }

    // Build reverse map: schema name -> discriminator value (before any mutations)
    const schemaToDiscriminatorValue = new Map<string, string>();
    for (const [value, ref] of Object.entries(discInfo.mapping)) {
      const schemaName = refToName(ref);
      if (schemaName && childrenForWrapper.includes(schemaName)) {
        schemaToDiscriminatorValue.set(schemaName, value);
      }
    }

    const originalMapping = discInfo.mapping;

    // In children placement, add constraints to children (before building oneOf so mapping stays current).
    // oneOf-branches placement constrains the finished wrappers instead (addDiscriminatorConstToBranches).
    if (opts.addDiscriminatorConst !== false && opts.discriminatorConstPlacement === 'children') {
      const result = addDiscriminatorConstToChildren(schemas, childrenForWrapper, discInfo, parentName, schemasGettingWrappers, construct);
      if (result.updatedMapping) {
        discInfo.mapping = result.updatedMapping;
      }
    }

    // Build oneOf refs using the (potentially updated) mapping
    const oneOfRefs: SchemaReference[] = childrenForWrapper.map(name => {
      const discValue = schemaToDiscriminatorValue.get(name);
      if (discValue && discInfo.mapping[discValue]) {
        return { $ref: discInfo.mapping[discValue] };
      }
      return { $ref: `#/components/schemas/${name}` };
    });

    const wrapperName = `${parentName}Polymorphic`;
    schemas[wrapperName] = {
      oneOf: oneOfRefs,
      discriminator: {
        propertyName: discInfo.propertyName,
        mapping: discInfo.mapping
      }
    };
    wrappers.set(parentName, { wrapperName, childNames: validChildren, mapping: originalMapping });
  }

  if (opts.onWarning) {
    for (const warning of allWarnings) {
      opts.onWarning(warning);
    }
  }

  return wrappers;
}

/**
 * Add discriminator constraints to children (children placement).
 * For parent self-references, creates a wrapper schema with allOf + constraint.
 */
function addDiscriminatorConstToChildren(
  schemas: Record<string, SchemaObject>,
  childNames: string[],
  discInfo: DiscriminatorInfo,
  parentName: string,
  schemasGettingWrappers: Set<string>,
  construct: Construct
): { updatedMapping?: Record<string, string> } {
  const updatedMapping: Record<string, string> = { ...discInfo.mapping };
  let mappingChanged = false;

  // Build reverse lookup: childName -> discriminator values (several values may map to one schema)
  const childToDiscValues = new Map<string, string[]>();
  for (const [value, ref] of Object.entries(discInfo.mapping)) {
    const childName = refToName(ref);
    if (childName) {
      childToDiscValues.set(childName, [...(childToDiscValues.get(childName) ?? []), value]);
    }
  }

  for (const childName of childNames) {
    const childSchema = schemas[childName];
    const discriminatorValues = childToDiscValues.get(childName);

    if (!childSchema || !discriminatorValues) continue;

    // Special handling for parent self-reference: create wrapper
    if (childName === parentName) {
      const wrapperName = `${parentName}OneOf`;
      schemas[wrapperName] = {
        allOf: [
          { $ref: `#/components/schemas/${parentName}` },
          createConstConstraint(discInfo.propertyName, discriminatorValues, construct)
        ]
      };
      for (const value of discriminatorValues) {
        updatedMapping[value] = `#/components/schemas/${wrapperName}`;
      }
      mappingChanged = true;
      continue;
    }

    // Skip adding const to children that will get their own wrappers
    // They will handle their own const via their OneOf wrapper
    if (schemasGettingWrappers.has(childName)) {
      continue;
    }

    // Add const to child's allOf if not already present
    if (!Array.isArray(childSchema.allOf)) {
      childSchema.allOf = [];
    }

    // Use shared helper to check for existing constraint
    if (!hasConstOrEnumConstraint(childSchema, discInfo.propertyName, discriminatorValues)) {
      childSchema.allOf.push(createConstConstraint(discInfo.propertyName, discriminatorValues, construct));
    }
  }

  return mappingChanged ? { updatedMapping } : {};
}

/**
 * Add discriminator constraints to the oneOf branches of the created wrappers
 * (oneOf-branches placement). Runs once chaining and merging are done, so each wrapper
 * has its final branches. A branch that points to another created wrapper is a nested
 * union whose own branches carry the constraints, so it is left as is, and other branches
 * are constrained only to the values no such nested union admits.
 */
function addDiscriminatorConstToBranches(
  schemas: Record<string, SchemaObject>,
  wrappers: Map<string, WrapperInfo>,
  construct: Construct
): void {
  const wrapperRefs = new Set(
    Array.from(wrappers.values(), ({ wrapperName }) => `#/components/schemas/${wrapperName}`)
  );
  const wrapperMappings = new Map(Array.from(wrappers.values(), ({ wrapperName, mapping }) => [wrapperName, mapping]));

  for (const { wrapperName } of wrappers.values()) {
    const wrapper = schemas[wrapperName];
    if (!hasDiscriminator(wrapper) || !Array.isArray(wrapper.oneOf)) continue;

    const { propertyName, mapping } = wrapper.discriminator;
    const entries = wrapper.oneOf;
    wrapper.oneOf = entries.map((entry): SchemaReference | SchemaObject => {
      if (!isSchemaReference(entry) || wrapperRefs.has(entry.$ref)) return entry;

      // Values a nested wrapper admits are left to it, unless it admits all of them
      const mapped = Object.keys(mapping).filter(value => mapping[value] === entry.$ref);
      const uncovered = mapped.filter(value =>
        !isCoveredByNestedUnion(schemas, entries, value, entry.$ref, propertyName, wrapper, name => wrapperMappings.get(name)));
      const values = uncovered.length > 0 ? uncovered : mapped;
      return values.length > 0
        ? { allOf: [{ $ref: entry.$ref }, createConstConstraint(propertyName, values, construct)] }
        : entry;
    });
  }
}

/**
 * Replace references using JSONPath.
 * Replace all non-composition references from parent to wrapper.
 */
function replaceReferencesWithWrappers(
  doc: OpenAPIDocument,
  wrappers: Map<string, WrapperInfo>
): void {
  const replacementMap = new Map(
    Array.from(wrappers.entries()).map(([parentName, { wrapperName }]) => [
      `#/components/schemas/${parentName}`,
      `#/components/schemas/${wrapperName}`
    ])
  );

  const replaceRefs = (obj: Record<string, unknown>): void => {
    if (!obj) return;
    const results = JSONPath({
      path: '$..$ref',
      json: obj,
      resultType: 'all',
    }) as JSONPathResult[];

    for (const result of results) {
      const replacement = typeof result.value === 'string' ? replacementMap.get(result.value) : undefined;
      if (replacement && result.parent && result.parentProperty !== undefined) {
        (result.parent as Record<string, unknown>)[result.parentProperty as keyof typeof result.parent] = replacement;
      }
    }
  };

  const isDirectCompositionRef = (pathParts: string[], refIndex: number): boolean => {
    // Direct composition ref: allOf[n].$ref or anyOf[n].$ref or oneOf[n].$ref
    return refIndex >= 2 &&
      (pathParts[refIndex - 2] === 'allOf' || pathParts[refIndex - 2] === 'anyOf' || pathParts[refIndex - 2] === 'oneOf') &&
      /^\d+$/.test(pathParts[refIndex - 1] ?? '');
  };

  // Process schemas separately to preserve direct composition refs
  const schemas = doc.components?.schemas;
  if (isValidObject(schemas)) {
    for (const schema of Object.values(schemas)) {
      if (!isValidObject(schema)) continue;

      // We process the entire schema but filter out direct composition refs during replacement
      const results = JSONPath({
        path: '$..$ref',
        json: schema,
        resultType: 'all',
      }) as JSONPathResult[];

      for (const result of results) {
        const pathParts = result.path
          .replace(/\['/g, '.')
          .replace(/'\]/g, '')
          .replace(/\[/g, '.')
          .replace(/\]/g, '')
          .split('.')
          .filter(Boolean);

        const refIndex = pathParts.lastIndexOf('$ref');

        // Skip direct composition refs (allOf/anyOf/oneOf array items)
        if (isDirectCompositionRef(pathParts, refIndex)) {
          continue;
        }

        const replacement = typeof result.value === 'string' ? replacementMap.get(result.value) : undefined;
        if (replacement && result.parent && result.parentProperty !== undefined) {
          (result.parent as Record<string, unknown>)[result.parentProperty as keyof typeof result.parent] = replacement;
        }
      }
    }
  }

  // Process other sections - replace all refs
  const sections = [
    doc.paths,
    doc.webhooks,
    doc.components?.requestBodies,
    doc.components?.responses,
    doc.components?.parameters,
    doc.components?.callbacks,
    doc.components?.links,
    doc.components?.headers,
  ];

  sections.filter(isValidObject).forEach(replaceRefs);
}

/**
 * Chain polymorphic wrappers.
 * If a wrapper's oneOf references another polymorphic parent, redirect to that parent's wrapper.
 */
function chainPolymorphicWrappers(
  schemas: Record<string, SchemaObject>,
  wrappers: Map<string, WrapperInfo>
): void {
  if (wrappers.size <= 1) return;

  for (const [parentName, { wrapperName }] of wrappers.entries()) {
    const wrapperSchema = schemas[wrapperName];
    if (!Array.isArray(wrapperSchema?.oneOf)) continue;

    wrapperSchema.oneOf = wrapperSchema.oneOf.map((entry): SchemaReference | SchemaObject => {
      if (!isSchemaReference(entry)) return entry;

      const targetName = entry.$ref ? refToName(entry.$ref) : null;
      const nestedWrapper = targetName && targetName !== parentName ? wrappers.get(targetName) : null;

      return nestedWrapper
        ? { $ref: `#/components/schemas/${nestedWrapper.wrapperName}` }
        : entry;
    });
  }
}

/**
 * Once wrappers are chained (and merged), make each one rely on a nested wrapper (a branch
 * that is another created wrapper) only for the values that wrapper maps to the same schema
 * (see `isCoveredByNestedUnion`):
 * - a branch whose values are all admitted through another nested wrapper is dropped, so its
 *   instances don't match two branches (a base mapping its subtypes' subtypes too). A nested
 *   wrapper branch counts as a branch for its base;
 * - with constraints on, a schema whose branch was chained to its own wrapper gets a constrained
 *   branch for the values that wrapper does not map to it (a base missing from its own mapping).
 */
function reconcileNestedWrapperBranches(
  schemas: Record<string, SchemaObject>,
  wrappers: Map<string, WrapperInfo>,
  construct: Construct,
  addConstraints: boolean
): void {
  const wrapperMappings = new Map(Array.from(wrappers.values(), ({ wrapperName, mapping }) => [wrapperName, mapping]));
  const schemaRef = (name: string): string => `#/components/schemas/${name}`;
  const baseRefs = new Map(Array.from(wrappers.entries(), ([base, { wrapperName }]) => [schemaRef(wrapperName), schemaRef(base)]));

  for (const [parentName, { wrapperName, mapping }] of wrappers.entries()) {
    const wrapper = schemas[wrapperName];
    const propertyName = wrapper?.discriminator?.propertyName;
    if (!Array.isArray(wrapper?.oneOf) || !propertyName) continue;

    const entries = wrapper.oneOf;
    const valuesFor = (ref: string, source = mapping): string[] => Object.keys(source).filter(value => source[value] === ref);
    const isCovered = (value: string, ref: string, through = entries): boolean =>
      isCoveredByNestedUnion(schemas, through, value, ref, propertyName, wrapper, name => wrapperMappings.get(name));

    const branches = entries.filter(entry => {
      if (!isSchemaReference(entry)) return true;
      // A nested wrapper branch stands for its base, and may be covered by another nested wrapper
      const target = baseRefs.get(entry.$ref) ?? entry.$ref;
      const others = entries.filter(other => other !== entry);
      // A wrapper admits its own base values. Aliases added by the parent get separate constraints below.
      const name = refToName(entry.$ref);
      const values = valuesFor(target, name ? wrapperMappings.get(name) : undefined);
      return values.length === 0 || !values.every(value => isCovered(value, target, others));
    });

    if (addConstraints) {
      for (const ref of new Set(Object.values(mapping))) {
        const childName = refToName(ref);
        const nested = childName && childName !== parentName ? wrappers.get(childName) : undefined;
        if (!nested || !entries.some(entry => isSchemaReference(entry) && entry.$ref === schemaRef(nested.wrapperName))) continue;

        const uncovered = valuesFor(ref).filter(value => !isCovered(value, ref));
        if (uncovered.length > 0) {
          branches.push({ allOf: [{ $ref: ref }, createConstConstraint(propertyName, uncovered, construct)] });
        }
      }
    }

    wrapper.oneOf = branches;
  }
}

/**
 * Update existing oneOf schemas to reference polymorphic wrappers.
 * This handles pre-existing oneOf schemas (not created by this transform) that reference
 * schemas which got polymorphic wrappers.
 * 
 * When mergeNestedOneOf is enabled, skip this step for pre-existing oneOf schemas
 * as they will be handled by post-processing expansion instead.
 */
function updateExistingOneOfReferences(
  schemas: Record<string, SchemaObject>,
  wrappers: Map<string, WrapperInfo>,
  opts: AllOfToOneOfOptions = {}
): void {
  if (wrappers.size === 0) return;

  const createdWrappers = new Set(Array.from(wrappers.values()).map(w => w.wrapperName));

  const updateRef = (ref: unknown): string => {
    if (typeof ref !== 'string') return String(ref);
    if (!ref.startsWith('#/components/schemas/')) return ref;
    const targetName = refToName(ref);
    const wrapper = targetName ? wrappers.get(targetName) : null;
    return wrapper ? `#/components/schemas/${wrapper.wrapperName}` : ref;
  };

  for (const [schemaName, schema] of Object.entries(schemas)) {
    if (!isValidObject(schema) || !Array.isArray(schema.oneOf)) continue;
    if (createdWrappers.has(schemaName)) continue;

    // When mergeNestedOneOf is enabled, skip updating pre-existing oneOf references
    // They will be expanded with discriminator children in post-processing
    if (opts.mergeNestedOneOf && schema.discriminator?.mapping) continue;

    // Update oneOf references
    schema.oneOf = schema.oneOf.map((entry): SchemaReference | SchemaObject =>
      isSchemaReference(entry) ? { $ref: updateRef(entry.$ref) } : entry
    );

    // Update discriminator mapping if present
    if (schema.discriminator?.mapping) {
      schema.discriminator.mapping = Object.fromEntries(
        Object.entries(schema.discriminator.mapping).map(([key, ref]) => [key, updateRef(ref)])
      );
    }
  }
}

/**
 * Remove discriminators from parent schemas.
 * Preserves discriminators on created wrapper schemas.
 */
function removeDiscriminatorFromParents(
  schemas: Record<string, SchemaObject>,
  wrappers: Map<string, WrapperInfo>,
  doc: OpenAPIDocument
): void {
  // Get names of created wrappers - these keep their discriminators
  const wrapperNames = new Set(Array.from(wrappers.values()).map(w => w.wrapperName));

  // Remove discriminators from original parent schemas that have wrappers
  for (const parentName of wrappers.keys()) {
    delete schemas[parentName]?.discriminator;
  }

  // Collect all children covered by any wrapper
  const allWrapperChildren = new Set<string>();
  for (const info of wrappers.values()) {
    for (const child of info.childNames) {
      allWrapperChildren.add(child);
    }
  }

  // Remove discriminators from non-wrapper schemas that only serve as inheritance
  // (they have wrapped children and aren't directly referenced outside composition)
  for (const [schemaName, schema] of Object.entries(schemas)) {
    if (!hasDiscriminator(schema) || wrappers.has(schemaName) || wrapperNames.has(schemaName)) continue;
    if (isReferencedOutsideComposition(schemaName, doc)) continue;

    // Skip pre-existing oneOf schemas - preserve their discriminators
    // Pre-existing oneOf schemas (those without allOf) should keep their discriminators
    // even if they reference wrapped children from allOf→oneOf conversion
    if (Array.isArray(schema.oneOf) && !Array.isArray(schema.allOf)) {
      continue;
    }

    const hasWrappedChild = Object.values(schema.discriminator.mapping).some(ref => {
      const childName = refToName(ref);
      return childName && (wrappers.has(childName) || allWrapperChildren.has(childName));
    });

    if (hasWrappedChild) {
      delete (schema as SchemaObject).discriminator;
    }
  }
}

/**
 * Merge nested oneOf schemas (post-processing).
 * 
 * When mergeNestedOneOf is enabled:
 * 1. Expands pre-existing oneOf arrays to include all discriminator.mapping children
 * 2. Flattens nested oneOf references by replacing wrapper refs with their contents
 *    (only when discriminator propertyNames match)
 */
function mergeNestedOneOfSchemas(schemas: Record<string, SchemaObject>, wrappers: Map<string, WrapperInfo>): void {
  if (!isValidObject(schemas)) return;

  const wrapperNames = new Set(Array.from(wrappers.values()).map(w => w.wrapperName));

  // Step 1: Expand pre-existing oneOf to include discriminator children
  for (const [schemaName, schema] of Object.entries(schemas)) {
    if (!isValidObject(schema) || !Array.isArray(schema.oneOf) || !schema.discriminator?.mapping) continue;

    const currentRefs = new Set(
      schema.oneOf
        .filter(isSchemaReference)
        .map(ref => refToName(ref.$ref))
        .filter((name): name is string => name !== null)
    );

    const toAdd: string[] = [];

    // Check each referenced schema for additional discriminator children
    for (const entry of schema.oneOf) {
      if (!isSchemaReference(entry)) continue;
      const refName = refToName(entry.$ref);
      if (!refName) continue;

      const refSchema = schemas[refName];
      
      // Only expand from schemas with matching propertyName
      if (refSchema?.discriminator?.propertyName === schema.discriminator?.propertyName && refSchema.discriminator?.mapping) {
        for (const [key, childRef] of Object.entries(refSchema.discriminator.mapping)) {
          if (typeof childRef === 'string') {
            const childName = refToName(childRef);
            if (childName && !currentRefs.has(childName) && schemas[childName]) {
              toAdd.push(childName);
              currentRefs.add(childName);
              // Add to parent's mapping
              if (schema.discriminator?.mapping && !schema.discriminator.mapping[key]) {
                schema.discriminator.mapping[key] = childRef;
              }
            }
          }
        }
      }
    }

    // Add discovered children to oneOf
    for (const name of toAdd) {
      schema.oneOf.push({ $ref: `#/components/schemas/${name}` });
    }
  }

  // Step 2: Flatten nested oneOf references
  for (const [schemaName, schema] of Object.entries(schemas)) {
    if (!isValidObject(schema) || !Array.isArray(schema.oneOf)) continue;

    const mappingRefs = new Set<string>();
    if (schema.discriminator?.mapping) {
      for (const ref of Object.values(schema.discriminator.mapping)) {
        if (typeof ref === 'string') mappingRefs.add(ref);
      }
    }

    const newOneOf: Array<SchemaReference | SchemaObject> = [];
    const newMappings: Record<string, string> = {};
    let changed = false;

    for (const entry of schema.oneOf) {
      if (!isSchemaReference(entry)) {
        newOneOf.push(entry);
        continue;
      }

      const refName = refToName(entry.$ref);
      if (!refName) {
        newOneOf.push(entry);
        continue;
      }

      const refSchema = schemas[refName];
      
      // Try to flatten if nested schema is a oneOf with matching propertyName
      if (isValidObject(refSchema) && Array.isArray(refSchema.oneOf) &&
          refSchema.discriminator?.propertyName === schema.discriminator?.propertyName) {
        
        // Check if all children from nested schema exist in parent's mapping
        const allChildrenInMapping = (refSchema.discriminator?.mapping
          ? Object.values(refSchema.discriminator.mapping).every(ref => 
              typeof ref === 'string' && mappingRefs.has(ref))
          : refSchema.oneOf.every(child => 
              isSchemaReference(child) && mappingRefs.has(child.$ref)));

        if (allChildrenInMapping) {
          // Promote children
          newOneOf.push(...refSchema.oneOf);
          if (refSchema.discriminator?.mapping) {
            Object.assign(newMappings, refSchema.discriminator.mapping);
          }
          changed = true;
          continue;
        }
      }

      newOneOf.push(entry);
    }

    if (changed) {
      // Remove duplicates
      const unique = new Map(
        newOneOf.map(e => [
          isSchemaReference(e) ? e.$ref : JSON.stringify(e),
          e
        ])
      );
      schema.oneOf = Array.from(unique.values());
      
      // Merge new mappings
      if (Object.keys(newMappings).length > 0 && schema.discriminator) {
        schema.discriminator.mapping = { ...schema.discriminator.mapping, ...newMappings };
      }
    }
  }
}

/**
 * Main transformation function.
 * Converts allOf + discriminator patterns to oneOf wrappers using JSONPath.
 */
export function allOfToOneOf(doc: OpenAPIDocument, opts: AllOfToOneOfOptions = {}): OpenAPIDocument {
  const schemas = doc?.components?.schemas;
  if (!isValidObject(doc) || !isValidObject(schemas)) return doc;

  const shouldAddDiscriminatorConst = opts.addDiscriminatorConst !== false;
  const shouldAddConstToExistingOneOf = opts.addDiscriminatorConstToExistingOneOf === true;
  const placement = opts.discriminatorConstPlacement ?? 'oneOf-branches';
  const construct = constructForOpenApiVersion(getOpenApiVersion(doc));

  const discriminatorParents = findDiscriminatorParents(schemas);

  // Early exit if nothing to do
  if (discriminatorParents.size === 0 && !opts.mergeNestedOneOf && !(shouldAddDiscriminatorConst && shouldAddConstToExistingOneOf)) {
    return doc;
  }

  const inheritanceGraph = buildInheritanceGraph(schemas);
  const wrappers = createPolymorphicWrappers(schemas, discriminatorParents, inheritanceGraph, doc, opts, construct);

  if (wrappers.size > 0) {
    replaceReferencesWithWrappers(doc, wrappers);
    chainPolymorphicWrappers(schemas, wrappers);
    updateExistingOneOfReferences(schemas, wrappers, opts);
  }

  // Merge nested oneOf BEFORE removing discriminators so mapping info is available
  if (opts.mergeNestedOneOf) {
    mergeNestedOneOfSchemas(schemas, wrappers);
  }

  if (wrappers.size > 0) {
    removeDiscriminatorFromParents(schemas, wrappers, doc);
    reconcileNestedWrapperBranches(schemas, wrappers, construct, shouldAddDiscriminatorConst);
  }

  if (shouldAddDiscriminatorConst && placement !== 'children') {
    addDiscriminatorConstToBranches(schemas, wrappers, construct);
  }

  // Post-pass: apply discriminator constraints to the oneOf+discriminator schemas that
  // already existed in the source document. The created wrappers are constrained above.
  if (shouldAddDiscriminatorConst && shouldAddConstToExistingOneOf) {
    applyDiscriminatorConst(doc, {
      mode: 'auto',
      placement,
      compatibilityMode: opts.discriminatorConstCompatibilityMode ?? true,
    }, Array.from(wrappers.values(), ({ wrapperName }) => wrapperName));
  }

  return doc;
}
