# oas-utils

Utilities for working with OpenAPI (OAS) documents. Includes tools to remove unused schemas, remove entries from oneOf, optimize allOf composition, convert allOf + discriminator patterns to oneOf + discriminator, clean up discriminator mappings, remove dangling `$ref` targets, and remove single-composition wrapper schemas. Use them as a CLI or as Redocly decorators.

## Definition of "unused schema"

"Unused" means a schema under `components.schemas` that is not referenced (directly or transitively) from anything reachable under the `paths` section. Exception: if a schema has an `allOf` that references a schema already considered used, that schema is also considered used. Traversal follows `$ref` chains found within schemas and follows `$ref` from `paths` into other components (e.g. `requestBodies`) to discover nested schema usage.

## Install

```
npm i -D oas-utils
```

Or clone this repo and build locally.

### Local global install

To install globally from a local clone:

```
npm install -g
```

This makes the `oas-utils` CLI available system-wide.

## CLI usage

### remove-unused

```
oas-utils remove-unused <input.yaml> -o output.yaml [--keep Name1 Name2] [--aggressive] [--ignore-parents NameX]
# Read from stdin and write to stdout
cat openapi.yaml | oas-utils remove-unused --keep CommonError > pruned.yaml
```

Options:
- --keep: schema names to keep regardless of usage; can be passed multiple times or as a variadic list (e.g., `--keep CommonError Pagination`).
- --aggressive: also prune other unused components referenced from paths (responses, headers, requestBodies, parameters, examples, links, callbacks, securitySchemes). Non-referenced entries in these sections are removed.
- --ignore-parents: schema names that shouldn't promote children via allOf (can be repeated). Useful to avoid allOf upward inclusion when the parent acts as an abstract/base.

### remove-oneof

Remove entries from oneOf and update discriminators:

```
oas-utils remove-oneof <input.yaml> --parent Pet --remove Cat --remove Dog -o output.yaml
# Or remove globally from all oneOf occurrences
oas-utils remove-oneof <input.yaml> --remove Cat
# Guess variant names: Cat, Cat_* will be included
oas-utils remove-oneof <input.yaml> --parent Pet --remove Cat --guess
```

Options:
- --parent: parent schema name containing oneOf; if omitted, removal is global across the document.
- --remove: schema name(s) to remove; can be repeated.
- --guess: expand each name to include variants starting with `<name>_`.

### optimize-allof

Optimize allOf composition by removing redundant references:

```
oas-utils optimize-allof <input.yaml> -o output.yaml
```

Options:
- -o, --output: write result to this file (defaults to stdout).

### allof-to-oneof

Convert allOf + discriminator patterns to oneOf + discriminator. This is useful for transforming inheritance-based polymorphic schemas into composition-based ones.

Specifically, it:
1. Identifies base schemas with discriminators
2. Finds concrete schemas that extend the base via allOf
3. Optionally adds discriminator constraints (enabled by default)
4. Creates a new oneOf wrapper schema containing all concrete types
5. Replaces references to the base schema with the wrapper schema (outside of allOf composition contexts)
6. Removes discriminators from base schemas that received wrappers
7. Optionally merges nested oneOf schemas by inlining references to schemas that only contain oneOf

```
oas-utils allof-to-oneof <input.yaml> -o output.yaml
# Optionally skip adding discriminator constraints
oas-utils allof-to-oneof <input.yaml> -o output.yaml --no-add-discriminator-const
# Optionally skip adding constraints for pre-existing oneOf+discriminator schemas
oas-utils allof-to-oneof <input.yaml> -o output.yaml --no-add-discriminator-const-to-existing-oneof
# Select where constraints are injected
oas-utils allof-to-oneof <input.yaml> -o output.yaml --discriminator-const-placement oneOf-branches
oas-utils allof-to-oneof <input.yaml> -o output.yaml --discriminator-const-placement children
# In children placement, skip allOf parents in mapped inheritance chains
oas-utils allof-to-oneof <input.yaml> -o output.yaml --discriminator-const-compatibility-mode
# Optionally skip transformation if only one specialization is found
oas-utils allof-to-oneof <input.yaml> -o output.yaml --ignore-single-specialization
# Optionally merge nested oneOf schemas
oas-utils allof-to-oneof <input.yaml> -o output.yaml --merge-nested-oneof
```

Options:
- -o, --output: write result to this file (defaults to stdout).
- --no-add-discriminator-const: do not add discriminator constraints.
- --no-add-discriminator-const-to-existing-oneof: do not add discriminator constraints for pre-existing `oneOf + discriminator` schemas.
- --discriminator-const-placement: where discriminator constraints are injected:
  - `oneOf-branches` (default): wraps each oneOf branch as `allOf: [$ref, constraint]`; child schemas are left unchanged.
  - `children` (legacy): injects constraints directly into mapped child schemas; a base mapped to itself gets a `<Base>OneOf` schema carrying its constraint. An intermediate base that is missing from its own mapping gets a constrained `allOf: [$ref, constraint]` branch in its parent's wrapper instead, since a constraint on the base itself would reject its subtypes.
- --discriminator-const-compatibility-mode: only relevant for `children` placement; skips allOf parent schemas if another mapped schema extends them.

Constraints use `const` for OpenAPI 3.1.x documents and `enum` otherwise, the same keyword `add-discriminator-const` picks in its default `auto` mode; the document's `openapi` version is not changed. Each mapped schema is constrained once, in the place the placement names (`children` placement has known exceptions: [#12](https://github.com/Amartus/oas-utils/issues/12), [#13](https://github.com/Amartus/oas-utils/issues/13)). Some hierarchies still give unions where a value matches two branches: `children` with `--merge-nested-oneof` ([#11](https://github.com/Amartus/oas-utils/issues/11)), and, in both placements, a nested base that an ancestor also maps under an alias ([#15](https://github.com/Amartus/oas-utils/issues/15)).
- --ignore-single-specialization: skip oneOf transformation if only one specialization is found (useful for bases with only one concrete implementation).
- --merge-nested-oneof: merge nested oneOf schemas by inlining references to schemas that only contain oneOf.

Example transformation (with addDiscriminatorConst enabled, default placement `oneOf-branches`):
- Base schema `Animal` with discriminator `type` and mapping `{Cat: ..., Dog: ...}`
- Concrete schemas `Cat` and `Dog` with `allOf: [{$ref: Animal}, {...}]`
- Creates `AnimalPolymorphic` with `oneOf: [Cat, Dog]` and the same discriminator
- Adds branch constraints such as (OpenAPI 3.1.x; a 3.0.x document gets `enum: ["Cat"]`):
  - `allOf: [{$ref: Cat}, {properties: {type: {const: "Cat"}}}]`
  - `allOf: [{$ref: Dog}, {properties: {type: {const: "Dog"}}}]`
- Replaces references to `Animal` with `AnimalPolymorphic` in array items and other polymorphic contexts

Branch placement is the default because it keeps discriminator narrowing local to the union branch and avoids parent/child conflicts in inheritance chains (especially when followed by `seal-schema`).

Legacy mode is still available via `--discriminator-const-placement children`. Combine it with `--discriminator-const-compatibility-mode` to skip mapped allOf parents and preserve historical behavior in mixed parent/child mappings.

### add-discriminator-const

Add discriminator constraints from discriminator mappings without running the full allOf-to-oneOf transformation.

This command supports the same placement strategies:
- `oneOf-branches` (default): constraints are attached to oneOf branches.
- `children` (legacy): constraints are attached directly to mapped child schemas.

Constraint keyword selection:
- `auto` (default): emits `enum` for OpenAPI 3.0.x and `const` for OpenAPI 3.1.x
- `const`: emits `const` only when the target document is OpenAPI 3.1.x
- `enum`: always emits `enum`
- `adapt`: upgrades the document to OpenAPI 3.1.0 (if needed) and emits `const`
- `--force-uplift`: upgrades an OpenAPI 3.0.x input to 3.1.0 before applying `auto` or `const`

If multiple discriminator values point to the same schema, `add-discriminator-const` always emits a single multi-value `enum` for that schema or branch, regardless of mode.

#### Placement strategies

Both variants start from the same input shape: a schema with `oneOf` and `discriminator.mapping`, for example a polymorphic parent such as `Animal` that maps discriminator values to `Cat` and `Dog`.

##### `oneOf-branches` (default)

This strategy keeps the mapped child schemas unchanged and injects the discriminator constraint at the parent's `oneOf` level.

For each discriminator mapping entry:
- if the matching `oneOf` branch is a bare `$ref`, it is rewritten as `allOf: [$ref, constraint]`
- if the branch already uses `allOf`, the constraint is appended to that `allOf`
- if the mapping points to a schema that is not present in `oneOf`, a new `allOf: [$ref, constraint]` branch is added

Example result:

```yaml
Animal:
  oneOf:
    - allOf:
        - $ref: '#/components/schemas/Cat'
        - type: object
          required: [type]
          properties:
            type:
              const: Cat
    - allOf:
        - $ref: '#/components/schemas/Dog'
        - type: object
          required: [type]
          properties:
            type:
              const: Dog
  discriminator:
    propertyName: type
    mapping:
      Cat: '#/components/schemas/Cat'
      Dog: '#/components/schemas/Dog'
```

This is the preferred mode because the discriminator narrowing stays local to the union branches. That avoids mutating shared child schemas and reduces conflicts in inheritance chains or later transforms such as `seal-schema`.

When a schema is targeted by multiple discriminator values, the injected branch constraint is consolidated into a single enum:

```yaml
Animal:
  oneOf:
    - allOf:
        - $ref: '#/components/schemas/Cat'
        - type: object
          required: [type]
          properties:
            type:
              enum: [Cat, Feline]
```

##### `children` (legacy)

This strategy mutates each mapped child schema directly. The command resolves each mapping `$ref`, finds the child schema under `components.schemas`, creates `allOf` if needed, and appends the discriminator constraint there.

Example result:

```yaml
Cat:
  allOf:
    - $ref: '#/components/schemas/Animal'
    - type: object
      properties:
        whiskers:
          type: boolean
    - type: object
      required: [type]
      properties:
        type:
          const: Cat

Dog:
  allOf:
    - $ref: '#/components/schemas/Animal'
    - type: object
      properties:
        barkVolume:
          type: integer
    - type: object
      required: [type]
      properties:
        type:
          const: Dog
```

This mode exists for compatibility with older workflows that expect discriminator constraints to live on the concrete child schemas themselves. It is more fragile in mixed inheritance hierarchies because a mapped schema may also act as an `allOf` parent for another mapped schema: a base mapped to itself that has subtypes cannot be constrained this way ([#10](https://github.com/Amartus/oas-utils/issues/10)).

The same multi-value rule applies here: if `Cat` is mapped from both `Cat` and `Feline`, the appended child constraint is a single `enum: [Cat, Feline]` fragment.

##### `--compatibility-mode` for `children`

Compatibility mode is only relevant with `--placement children`.

It detects mapped schemas that are referenced as `allOf` parents by other mapped schemas and skips adding discriminator constraints to those parent schemas. This prevents incorrectly constraining intermediate abstract types.

Use it for hierarchies like:

```yaml
Animal:
  discriminator:
    propertyName: type
    mapping:
      Mammal: '#/components/schemas/Mammal'
      Dog: '#/components/schemas/Dog'

Mammal:
  allOf:
    - $ref: '#/components/schemas/Animal'

Dog:
  allOf:
    - $ref: '#/components/schemas/Mammal'
```

In that case `Mammal` is a mapped schema, but it is also a parent of `Dog`. With compatibility mode enabled, `Mammal` is skipped and only true leaf schemas receive constraints.

```
oas-utils add-discriminator-const <input.yaml> -o output.yaml
# Force OAS 3.1 uplift so auto/const can emit const
oas-utils add-discriminator-const <input.yaml> -o output.yaml --force-uplift
# Force legacy placement
oas-utils add-discriminator-const <input.yaml> -o output.yaml --placement children
# In legacy placement, skip allOf parents in mapped inheritance chains
oas-utils add-discriminator-const <input.yaml> -o output.yaml --placement children --compatibility-mode
# Select keyword strategy
oas-utils add-discriminator-const <input.yaml> -o output.yaml --mode auto
oas-utils add-discriminator-const <input.yaml> -o output.yaml --mode const
oas-utils add-discriminator-const <input.yaml> -o output.yaml --mode enum
oas-utils add-discriminator-const <input.yaml> -o output.yaml --mode adapt
```

Options:
- -o, --output: write result to this file (defaults to stdout).
- --mode: discriminator keyword mode (`auto`, `const`, `enum`, `adapt`).
- --force-uplift: upgrade OpenAPI 3.0.x inputs to 3.1.0 before generating constraints.
- --placement: placement strategy (`oneOf-branches` default, `children` legacy).
- --compatibility-mode: only applies to `children` placement; skips mapped allOf parent schemas when a mapped child extends them.

### cleanup-discriminators

Clean up discriminator mappings by removing entries that reference non-existent schemas. This is useful when schemas are removed but discriminator mappings are not updated, leaving dangling references. Optionally, remove entire discriminators from schemas matching specified patterns.

```
oas-utils cleanup-discriminators <input.yaml> -o output.yaml
# Read from stdin and write to stdout
cat openapi.yaml | oas-utils cleanup-discriminators > cleaned.yaml
# Remove discriminators from schemas matching patterns
oas-utils cleanup-discriminators spec.yaml --remove-patterns "*_RES" "*Response" -o output.yaml
```

Options:
- -o, --output: write result to this file (defaults to stdout).
- --remove-patterns: schema name patterns for which discriminators should be removed entirely (supports glob-style wildcards like `*`).

Example:
- Original discriminator mapping: `{cat: '#/components/schemas/Cat', dog: '#/components/schemas/Dog', bird: '#/components/schemas/Bird'}`
- After removing `Bird` schema: mapping entries `bird` is invalid
- After cleanup: `{cat: '#/components/schemas/Cat', dog: '#/components/schemas/Dog'}`

### remove-single-composition

Remove single-composition wrapper schemas. A single-composition schema is one whose only content is a single `allOf`, `anyOf`, or `oneOf` containing exactly one `$ref`. Such schemas add indirection without semantic value and are replaced by their target reference.

```
oas-utils remove-single-composition <input.yaml> -o output.yaml
# Read from stdin and write to stdout
cat openapi.yaml | oas-utils remove-single-composition > cleaned.yaml
# Keep specific schemas from removal with exact name
oas-utils remove-single-composition input.yaml --keep LegacyWrapper --keep DeprecatedWrapper
# Keep schemas using wildcard patterns
oas-utils remove-single-composition input.yaml --keep "Legacy*" --keep "*Wrapper"
# Exclude schemas using negative patterns
oas-utils remove-single-composition input.yaml --keep "!*Test" --keep "!*Deprecated"
# Combine positive and negative patterns (keep Legacy* but not *Test)
oas-utils remove-single-composition input.yaml --keep "Legacy*" --keep "Deprecated*" --keep "!*Test"
```

Options:
- `-o, --output`: write result to this file (defaults to stdout).
- `--aggressive`: also remove schemas with extra keywords (e.g. `description`, `discriminator`) alongside the composition keyword, unless `properties` is present.
- `--keep <names...>`: schema name patterns to keep regardless of whether they are single-composition wrappers (can be repeated).

**Wildcard Pattern Support:**

The `--keep` option supports glob-style wildcard patterns for flexible schema matching:

- **Exact match**: `Foo` - matches only "Foo" (no wildcards)
- **Prefix match**: `Foo*` - matches schemas starting with "Foo" (e.g., "Foo", "FooBar", "FooBarBaz")
- **Suffix match**: `*Bar` - matches schemas ending with "Bar" (e.g., "Bar", "FooBar", "MyFooBar")
- **Substring match**: `*Baz*` - matches schemas containing "Baz" anywhere (e.g., "Baz", "FooBaz", "BazBar", "FooBazBar")
- **Match all**: `*` - matches everything
- **Negative patterns**: `!Pattern` - exclude schemas matching "Pattern" (can combine wildcards: `!*Test`, `!Deprecated*`)

**Pattern Matching Logic:**

- **No patterns**: All eligible single-composition schemas are removed (default behavior)
- **Positive patterns only** (e.g., `--keep "Foo*" --keep "Bar"`): Only schemas matching at least one pattern are kept
- **Negative patterns only** (e.g., `--keep "!*Test"`): All schemas EXCEPT those matching negative patterns are kept
- **Mixed patterns** (e.g., `--keep "Legacy*" --keep "!*Test"`): Schemas must match at least one positive pattern AND must NOT match any negative pattern

**Pattern Examples:**

```bash
# Keep all schemas starting with "Legacy" or "Deprecated"
oas-utils remove-single-composition spec.yaml --keep "Legacy*" --keep "Deprecated*"

# Keep all schemas ending with "Wrapper" or "Ref"
oas-utils remove-single-composition spec.yaml --keep "*Wrapper" --keep "*Ref"

# Remove all test schemas (keep everything except those ending in "Test")
oas-utils remove-single-composition spec.yaml --keep "!*Test"

# Keep Legacy/Deprecated schemas but exclude test variants
oas-utils remove-single-composition spec.yaml --keep "Legacy*" --keep "Deprecated*" --keep "!*Test"
# Results: "LegacyUser" ✓ kept, "LegacyTest" ✗ removed, "DeprecatedProduct" ✓ kept, "Test" ✗ removed

# Keep specific names and patterns
oas-utils remove-single-composition spec.yaml --keep "User" --keep "Product*" --keep "*Response"
```

Examples:

**Basic removal:**
- Schema `Foo` with `allOf: [{$ref: '#/components/schemas/Bar'}]`
- `Foo` is removed and all references to `Foo` are replaced with `Bar`

**Transitive chain resolution:**
- If `A`→`B`→`C` are all single-composition (none kept), both `A` and `B` are removed and references point to `C`
- Output: `A → C`, `B → C`

**Chain resolution with kept intermediate schema:**
- If `A`→`B`→`C` are all single-composition but `B` is kept with `--keep B`, only `A` is removed
- Output: `A → B` (chain stops at B)
- `B` is preserved in the document with its reference to `C` unchanged

### seal-schema

Seal object schemas to prevent additional properties. This ensures every final object shape exposed in the API is sealed (no additional properties allowed), without breaking schemas that are extended via `allOf`.

The algorithm:
1. Identifies schemas that are bases for extension (referenced in `allOf`)
2. For each such schema, creates a `Core` variant and a sealed wrapper
3. Rewrites `allOf` references to point to `Core` variants (allowing extension)
4. Seals composition roots (`allOf`, `anyOf`, `oneOf`) and direct-use schemas

This ensures:
- **Objects used directly** in fields or arrays are fully sealed
- **Objects used as bases** for extension remain unsealed internally but are sealed at the wrapper level
- **anyOf/oneOf compositions** remain valid alternatives and are sealed at the outer level

```
oas-utils seal-schema <input.yaml> -o output.yaml
# Use unevaluatedProperties: false (default, recommended for JSON Schema 2019-09+)
oas-utils seal-schema <input.yaml> -o output.yaml --use-unevaluated-properties
# Use additionalProperties: false instead
oas-utils seal-schema <input.yaml> -o output.yaml --use-additional-properties
# Automatically upgrade OpenAPI 3.0.x to 3.1.0 or JSON Schema to draft 2020-12
oas-utils seal-schema <input.yaml> -o output.yaml --uplift
```

Options:
- -o, --output: write result to this file (defaults to stdout).
- --use-unevaluated-properties: use `unevaluatedProperties: false` (default, better for JSON Schema 2019-09+).
- --use-additional-properties: use `additionalProperties: false` instead.
- --uplift: automatically upgrade OpenAPI version to 3.1.0 or JSON Schema to draft 2020-12 to support `unevaluatedProperties`.

Compatibility notes:
- When sealing against OpenAPI 3.0.x or JSON Schema draft-07, the CLI now detects `allOf` references and raises an error if `--use-additional-properties` is requested (because `additionalProperties:false` cannot cover compositions reliably). Use `--use-unevaluated-properties` together with `--uplift`, or manually upgrade the document, to avoid the error.
- The tool relies on `jsonpath-plus` for these checks, so users can expect faster detection of `allOf` + `$ref` patterns that trigger compatibility constraints.

**Note**: `unevaluatedProperties` is only supported in OpenAPI 3.1+ or JSON Schema 2019-09+. If your document uses an earlier version and you want to use `unevaluatedProperties`, either:
- Use the `--uplift` option to automatically upgrade the version
- Manually upgrade your document to a compatible version
- Use `--use-additional-properties` instead

Example transformation:
- Original `Animal` schema (object-like, referenced in `allOf` by `Cat`)
- Becomes: `AnimalCore` (unsealed original) + `Animal` wrapper with `allOf: [{$ref: AnimalCore}]` and `unevaluatedProperties: false`
- `Cat` now uses `allOf: [{$ref: AnimalCore}, {...}]` allowing safe extension
- Direct references to `Animal` point to the sealed wrapper
- Inline objects and composition roots are sealed with appropriate keywords

## As Redocly decorators

1) Add the plugin to `plugins` in your `redocly.yaml` (path relative to the config):

```
plugins:
  - ./node_modules/oas-utils/dist/redocly/plugin.js
```

2) Enable the decorators:

```
decorators:
  # Remove unused schemas
  oas-utils/remove-unused:
    keep: [CommonError, Pagination]
    aggressive: true

  # Remove entries from oneOf (and update discriminator mappings)
  oas-utils/remove-oneof:
    parent: Pet             # optional; if omitted, removal is global
    remove: [Cat, Cat_variant1]
    guess: false

  # Optimize allOf composition
  oas-utils/optimize-allof: {}

  # Convert allOf + discriminator to oneOf + discriminator
  oas-utils/allof-to-oneof:
    addDiscriminatorConst: true
    addDiscriminatorConstToExistingOneOf: true
    discriminatorConstPlacement: oneOf-branches
    discriminatorConstCompatibilityMode: true
    ignoreSingleSpecialization: false

  # Add discriminator constraints (standalone)
  oas-utils/add-discriminator-const:
    mode: auto
    placement: oneOf-branches
    compatibilityMode: false

  # Clean up discriminator mappings
  oas-utils/cleanup-discriminators:
    # Optional: remove discriminators from schemas matching these patterns
    # removeDiscriminatorPatterns:
    #   - '*_RES'
    #   - '*Response'

  # Remove dangling $ref entries that point to missing component schemas
  oas-utils/remove-dangling-refs: {}

  # Remove single-composition wrapper schemas
  oas-utils/remove-single-composition: {}

  # Seal object schemas
  oas-utils/seal-schema:
    useUnevaluatedProperties: true
    uplift: false  # Set to true to automatically upgrade OpenAPI/JSON Schema version
```

3) Run bundling with Redocly CLI and the decorators will apply the transformations. With `aggressive: true`, unused non-schema components (responses, headers, requestBodies, etc.) are removed as well.

The `remove-dangling-refs` decorator mirrors `removeDanglingRefs`, dropping `$ref`s whose targets are missing so bundling ends up free of dangling references.

Notes:
- Preferred plugin id is `oas-utils`. Old aliases `oas-remove-unused/remove-unused-schemas` and `oas-remove-unused/remove-from-oneof` still work.

## Programmatic usage

```
import {
  addDiscriminatorConst,
  cleanupDiscriminatorMappings,
  removeDanglingRefs,
  removeSingleComposition,
  removeUnusedSchemas,
  allOfToOneOf,
  sealSchema,
} from 'oas-utils';

// Remove unused schemas
removeUnusedSchemas(doc, { keep: ['CommonError'], aggressive: true });

// Convert allOf + discriminator to oneOf + discriminator
allOfToOneOf(doc, {
  addDiscriminatorConst: true,
  addDiscriminatorConstToExistingOneOf: true,
  discriminatorConstPlacement: 'oneOf-branches',
  discriminatorConstCompatibilityMode: true,
  mergeNestedOneOf: false,
});

// Add discriminator constraints without running allOf-to-oneOf
addDiscriminatorConst(doc, {
  mode: 'auto',
  placement: 'oneOf-branches',
});

// Clean up discriminator mappings
const result = cleanupDiscriminatorMappings(doc);
console.log(`Removed ${result.mappingsRemoved} invalid mappings from ${result.schemasChecked} schemas`);

// Clean up discriminator mappings and remove discriminators from schemas matching patterns
const resultWithPatterns = cleanupDiscriminatorMappings(doc, {
  removeDiscriminatorPatterns: ['*_RES', '*Response']
});
console.log(`Removed ${resultWithPatterns.discriminatorsRemoved} discriminator(s) from matching schemas`);
console.log(`Removed schemas: ${resultWithPatterns.removedDiscriminators.join(', ')}`);

// Seal object schemas
sealSchema(doc, { useUnevaluatedProperties: true, uplift: true });

// Remove dangling refs (aggressive mode prunes external URIs too)
const dangling = removeDanglingRefs(doc, { aggressive: true });
console.log(`Removed ${dangling.removed} dangling $ref(s)`);

// Remove single-composition wrapper schemas
const single = removeSingleComposition(doc);
console.log(`Removed ${single.schemasRemoved} single-composition schema(s)`);
```

## Notes
- This tool resolves direct and transitive `$ref` usages of `components.schemas` and deletes unreferenced definitions. Starting points are only what’s reachable from `paths`.
- Special rule: any schema with `allOf` that references a used schema is also considered used.
- With `--aggressive`, unused non-schema components (responses, headers, requestBodies, parameters, examples, links, callbacks, securitySchemes) are removed as well.
- YAML and JSON are supported; output format follows `-o` extension, otherwise YAML.

## Development and tests

Run builds and unit tests (fixture-based):

```
npm run build
npm run test
```

Fixture files live under `test/resources` as `<name>.input.yaml`, `<name>.expected.yaml`, with optional `<name>.options.json` to pass core options like `{ "keep": ["Foo"], "aggressive": true }`.

### Development run

For rapid development and testing, use the dev script to run the CLI with auto-reload:

```
npm run dev <command> <input.yaml> [options]
```

Examples:

```
# Test remove-unused with auto-reload on code changes
npm run dev remove-unused examples/petstore.yaml -o output.yaml --keep CommonError

# Test allof-to-oneof transformation
npm run dev allof-to-oneof examples/polymorphic-minimal.yaml -o output.yaml

# Test seal-schema with uplift
npm run dev seal-schema examples/petstore.yaml -o output.yaml --uplift
```

The dev script uses `tsx watch` to automatically restart the CLI when source files change, making it easy to test your changes without rebuilding.
