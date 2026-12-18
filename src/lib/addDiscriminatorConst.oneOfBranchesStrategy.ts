import {
  createConstConstraint,
  hasConstraintInOneOfEntry,
  isCoveredByNestedUnion,
  isNestedUnion,
  isSchemaReference,
  oneOfEntryTargetsRef,
} from './discriminatorConstraintUtils.js';
import type { DiscriminatorContext } from './addDiscriminatorConst.types.js';

/**
 * Strategy: inject discriminator constraints into `oneOf` entries on the **parent** schema.
 *
 * For each `(discriminatorValue, $ref)` pair in the mapping this function:
 *
 * 1. Searches the parent's `oneOf` array for an entry that already targets the given `$ref`.
 *
 * 2. **Entry not found** - appends a new wrapper `{ allOf: [{ $ref }, constraint] }` to `oneOf`.
 *    This covers the case where the mapping references a schema that is not yet listed in the
 *    parent's `oneOf`. Values a nested union branch (a `oneOf` branch that discriminates on the
 *    same property) maps to the same schema, and will be constrained to admit, are left to it
 *    (see `isCoveredByNestedUnion`); the new entry is constrained to the other values, and not
 *    added if there are none. Entries found below are constrained to those other values too.
 *
 * 3. **Entry found, already constrained** - skips silently (idempotent).
 *
 * 4. **Entry found, bare `$ref`** - replaces the entry with `{ allOf: [{ $ref }, constraint] }`
 *    so the reference is preserved while gaining the discriminator constraint.
 *
 * 5. **Entry found, already an `allOf` wrapper** - appends the constraint object to the
 *    existing `allOf` array without altering other members.
 *
 * Mapping targets that are themselves nested unions (see `isNestedUnion`) are skipped: their
 * own branches carry the constraints, and constraining them to the values mapped here would
 * reject the other values they admit.
 *
 * @returns `true` if at least one `oneOf` entry was modified or added.
 */
export function addConstraintsToOneOfBranches(ctx: DiscriminatorContext): boolean {
  const { schemas, schema, propertyName, mappingTargets, construct, discriminatorPropertyType, nestedUnionMapping, result } = ctx;

  if (!Array.isArray(schema.oneOf)) {
    return false;
  }

  const oneOfEntries = schema.oneOf as unknown[];
  let schemaUpdated = false;

  for (const { ref, values } of mappingTargets) {
    if (isNestedUnion(schemas, ref, propertyName, schema)) {
      continue;
    }

    const index = oneOfEntries.findIndex(entry => oneOfEntryTargetsRef(entry, ref));
    const uncovered = values.filter(
      value => !isCoveredByNestedUnion(schemas, oneOfEntries, value, ref, propertyName, schema, nestedUnionMapping)
    );
    // A schema with a branch of its own keeps all its values if a nested union covers every one
    const constraintValues = uncovered.length > 0 ? uncovered : values;
    const constraint = createConstConstraint(propertyName, constraintValues, construct, discriminatorPropertyType);

    if (index === -1) {
      if (uncovered.length === 0) {
        continue;
      }
      oneOfEntries.push({ allOf: [{ $ref: ref }, constraint] });
      schemaUpdated = true;
      result.constAdded++;
      continue;
    }

    const existing = oneOfEntries[index];
    if (hasConstraintInOneOfEntry(existing, propertyName, constraintValues)) {
      continue;
    }

    if (isSchemaReference(existing)) {
      oneOfEntries[index] = { allOf: [{ $ref: existing.$ref }, constraint] };
      schemaUpdated = true;
      result.constAdded++;
      continue;
    }

    if (existing && typeof existing === 'object' && Array.isArray((existing as Record<string, unknown>).allOf)) {
      ((existing as Record<string, unknown>).allOf as unknown[]).push(constraint);
      schemaUpdated = true;
      result.constAdded++;
    }
  }

  return schemaUpdated;
}
