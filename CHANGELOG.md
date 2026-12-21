# Changelog

## [0.12.0] - 2026-12-21
### Changed
- Node.js 22 or later is required (`engines` was `>=18`). Node.js 18 and 20 are end of life, and CI now runs on Node.js 24.

## [0.11.0] - 2026-12-18
### Fixed
- `allOfToOneOf` no longer emits `const` into OpenAPI 3.0.x documents ([#7](https://github.com/Amartus/oas-utils/issues/7)). Discriminator constraints now use `const` for OpenAPI 3.1.x and `enum` otherwise, the keyword `addDiscriminatorConst` picks in `auto` mode, so `allof-to-oneof` and `allof-to-oneof --no-add-discriminator-const` followed by `add-discriminator-const` use the same keyword.
- `allOfToOneOf` now honours `discriminatorConstPlacement` for the wrappers it creates and constrains each mapped schema once ([#7](https://github.com/Amartus/oas-utils/issues/7)). With `oneOf-branches` (the default), child schemas used to receive a `const` anyway, and with `addDiscriminatorConstToExistingOneOf` (the CLI default) the `oneOf` branches were then constrained a second time.
- The `addDiscriminatorConstToExistingOneOf` post-pass now processes only the `oneOf` + discriminator schemas of the input document, as documented, not the wrappers `allOfToOneOf` creates. In nested hierarchies, where a mapped schema has its own wrapper, it used to add a second branch for that schema with `oneOf-branches`, so the schema's own instances matched two branches; with `children`, it constrained that schema to its own discriminator value, which every schema extending it inherits. (`allOfToOneOf` itself can still do that with `children` placement when the schema only gets its wrapper in the second pass: [#12](https://github.com/Amartus/oas-utils/issues/12).)
- `addDiscriminatorConst` (and the `allOfToOneOf` post-pass for pre-existing `oneOf` schemas) now leaves nested unions alone: a mapping target that is itself a `oneOf` union discriminating on the same property carries the constraints on its own branches. With `oneOf-branches` placement, a branch pointing at such a union is no longer constrained to the values mapped to it, and no extra branch is appended for a value the nested union admits: one it maps to the same schema itself, or, if it has no entry for the value, one it admits the same way through its own nested unions (a nested union that is excluded or has no mapping of its own isn't constrained, so it is not relied on); with `children` placement, no constraint is written into the union itself. Before, running `allof-to-oneof --no-add-discriminator-const` followed by `add-discriminator-const` on a nested hierarchy gave a `oneOf` where the nested base matched two branches, and a pre-existing `oneOf` that referenced a wrapped base rejected the base's subtypes (with `children`, the wrapper itself was constrained, which broke every use of it).
- `allOfToOneOf` no longer lists a subtype as a branch of a wrapper when a nested wrapper already admits it, at any depth: a base whose mapping also lists its subtypes' subtypes (`Animal` maps `Cat`, `Panthera`, `Lion`; `Cat` maps `Panthera`, `Lion`) used to get `Panthera` and `Lion` branches next to `CatPolymorphic`, so their instances matched two branches; one level up (`Animal` also maps `Mammal`, which maps `Cat`), `CatPolymorphic` itself is no longer listed next to `MammalPolymorphic`. With `oneOf-branches` placement, a subtype mapped under a value its nested wrapper doesn't map keeps its branch, constrained to that value only. An intermediate base missing from its own mapping (`Pet` maps only `Cat` and `Dog`) now keeps a constrained branch next to its nested wrapper; its value used to match no branch. With the default `oneOf-branches` placement, `allof-to-oneof` now gives the same output for such hierarchies as `allof-to-oneof --no-add-discriminator-const` followed by `add-discriminator-const`.
- `allOfToOneOf` gives a schema mapped by several discriminator values (`Cat` and `Feline` → `Cat`) one `oneOf` branch admitting all of them. It used to create one identical branch per value, so none of the values validated, and `children` placement constrained the schema to only one of its values.
- The `oas-utils/allof-to-oneof` Redocly decorator now passes `addDiscriminatorConstToExistingOneOf`, `discriminatorConstPlacement` and `discriminatorConstCompatibilityMode` through to `allOfToOneOf`, as the README documents; they were ignored.

### Changed
- With the default `oneOf-branches` placement, `allOfToOneOf` no longer creates `<Base>OneOf` schemas: a base mapped to itself is constrained on its `oneOf` branch like every other mapped schema, and its mapping entry keeps pointing at the base. With default options, the library and the Redocly decorator therefore put the constraints on the wrappers' `oneOf` branches instead of the child schemas. `discriminatorConstPlacement: 'children'` keeps the previous layout, `<Base>OneOf` schemas included.

### Added
- `exclude` option on `addDiscriminatorConst`: names of `oneOf` + discriminator schemas to leave untouched. A union that has an excluded union as a branch does not rely on it to admit the values it maps.

### Known limitations
- `children` placement can leave some values matching no branch or two: a base mapped to itself that has subtypes, run through `add-discriminator-const` alone ([#10](https://github.com/Amartus/oas-utils/issues/10)); `children` with `--merge-nested-oneof` ([#11](https://github.com/Amartus/oas-utils/issues/11)); an intermediate base that only gets its wrapper in the second pass ([#12](https://github.com/Amartus/oas-utils/issues/12)); a schema mapped by two parents under different values ([#13](https://github.com/Amartus/oas-utils/issues/13)). Use the default `oneOf-branches` placement where possible.
- `add-discriminator-const` cannot make a schema shared by two sibling nested unions exclusive ([#14](https://github.com/Amartus/oas-utils/issues/14)), and with `allof-to-oneof` a nested base that an ancestor also maps under an alias still leaves its subtypes matching two branches ([#15](https://github.com/Amartus/oas-utils/issues/15)).

## [0.10.5] - 2026-07-27
### Fixed
- `removeUnusedSchemas` no longer keeps unreferenced `allOf` subtypes when a sibling subtype sharing the same base is referenced from `paths` more than once ([#4](https://github.com/Amartus/oas-utils/issues/4)). A repeated schema `$ref` in the path seed walk used to fall through into the schema body, marking its `allOf` parent as directly referenced and promoting every subtype of that parent. Schema `$ref`s are now terminal in that walk; schema bodies are traversed only by the main reference walk, which keeps `allOf` parents out of the promotion roots. Pruning is now independent of how many times a schema is referenced from `paths`, so shared base types no longer need to be listed in `ignoreParents`.

## [0.10.4] - 2026-04-13
### Added
- `exclude` option on `sealSchema` / `runSealSchema` / CLI `--exclude` / Redocly decorator `exclude`: a list of schema names that are excluded from sealing entirely (no sealing keyword added, no Core/wrapper split).
- `forceSealing` option on `sealSchema` / `runSealSchema` / CLI `--force-sealing` / Redocly decorator `forceSealing`: when `true`, seals schemas even if they explicitly set `additionalProperties` or `unevaluatedProperties` to `true`.

### Changed
- Schemas inside a `not` clause are no longer sealed (`unevaluatedProperties` / `additionalProperties` are not injected into `not` sub-schemas).
- Sealing is skipped when a schema already defines `additionalProperties` or `unevaluatedProperties` (any value), preventing existing constraints from being overridden.
- Schemas with `additionalProperties: true` or `unevaluatedProperties: true` (explicitly open) are now skipped with a `console.warn` message instead of silently. The warning advises using `forceSealing` to override.
- The Core/wrapper split is also skipped for schemas that are already sealed or are in the `exclude` list.

## [0.10.3] - 2026-04-10
### Changed
- Refactored discriminator property type resolution to travers whole inheritence tree
### Added
- Test coverage for multi-level `$ref` ancestry traversal (property type resolved two hops away) and cycle safety in circular `allOf` references.

## [0.10.2] - 2026-04-10
### Changed
- `addDiscriminatorConst` now propagates the JSON Schema `type` of the discriminator property into generated `const`/`enum` constraint fragments. When the parent schema defines a `type` for the discriminator property (e.g. `type: string`) — directly in `properties` or inside an `allOf` member — that type is included in the emitted constraint (e.g. `{ type: string, const: "Cat" }`).
- `createConstConstraint` helper accepts an optional `propertyType` parameter to carry the property's type into the constraint object.

### Added
- `DiscriminatorContext` now carries an optional `discriminatorPropertyType` field resolved from the parent schema.
- Test coverage for type propagation in both `children` and `oneOf-branches` placement modes, and for cases where no type is defined.

## [0.10.1] - 2026-04-09
### Changed
- `addDiscriminatorConst` now treats `auto` as `OpenAPI 3.0.x -> enum` and `OpenAPI 3.1.x -> const`.
- `addDiscriminatorConst` now collapses multiple discriminator values targeting the same schema into a single multi-value `enum` in both `oneOf-branches` and `children` placement modes.
- Standalone `add-discriminator-const` surfaces now support a `forceUplift` / `--force-uplift` option to upgrade OpenAPI 3.0.x inputs to 3.1.0 before generating constraints.

### Fixed
- Updated direct and integration discriminator-constraint tests to cover the new OpenAPI-version semantics, uplift behavior, idempotency, and multi-value mapping support.

## [0.10.0] - 2026-03-28
### Added
- New `addDiscriminatorConst` transformation that adds `const`/`enum` constraints to oneOf branches based on discriminator mappings.
- `add-discriminator-const` CLI command with `--mode` (`auto`/`const`/`enum`/`adapt`) and `--placement` (`oneOf-branches`/`children`) options.
- `add-discriminator-const` Redocly decorator (`oas-utils/add-discriminator-const`).
- `compatibilityMode` option to skip adding constraints to intermediate/base types in multi-level inheritance hierarchies.
- `--adapt` mode that automatically upgrades OAS 3.0.x documents to 3.1.0 when `const` constraints are needed.

### Changed
- `allOfToOneOf` now reuses shared `createConstConstraint` and `hasConstOrEnumConstraint` helpers from `addDiscriminatorConst`, removing internal duplicates.
- Refactored test suite to improve code reuse via shared `testBuilders.ts` helpers.

## [0.9.1] - 2026-03-13
### Added
- Added `removeDiscriminatorMatchers` support in `cleanupDiscriminatorMappings` options to allow custom predicate-driven discriminator removal.
- Added test coverage for matcher-based discriminator removal and combined pattern + matcher behavior.

## [0.9.0]
### Added
Added distribution as CJS

## [0.8.0]

### Added
- `inline-schema` CLI command with chain mode and combiner selection (allOf/oneOf/anyOf).
- Inline schema APIs (`inlineSchema`, `batchInlineSchemas`) and Redocly decorator (`inline-schema`).
- Inline schema examples and test coverage for inlining behavior and oasUtils helpers.
- ESLint configuration and npm scripts to enable linting.

### Changed
- `allOfToOneOf` now treats nested refs inside `allOf` items (e.g. `allOf[1].properties.*.$ref`) as outside composition usage.

### Fixed
- `allOfToOneOf` wrapper creation now triggers when the base schema is referenced via nested `$ref` inside `allOf` item properties.

## [0.7.3] - 2026-02-18

### Changed
- Added support for pattern matching in `--keep`

## [0.7.2] - 2026-02-16
### Added
- Enhanced `remove-single-composition` with `--keep` CLI option to specify schema names that should be preserved, even if they are single-composition wrappers.
- Added `replacements` tracking to `removeSingleComposition` API, returning a map of removed schemas to their replacement targets for transparency and debugging.

### Changed
- Improved transitive chain resolution in `remove-single-composition` to respect the `keep` predicate: when an intermediate schema in a chain is marked to keep, the resolution stops at that schema instead of continuing through it. For example, if A→B→C but B is kept, A will resolve to B (not C).

## [0.7.0] - 2026-02-13
### Added
- `remove-single-composition` operation: removes single-composition wrapper schemas (schemas whose only content is a single `allOf`, `anyOf`, or `oneOf` with one `$ref`) and rewires all references to point directly to the target schema. Supports transitive chain resolution and discriminator mapping updates. Available as CLI command, Redocly decorator (`oas-utils/remove-single-composition`), and programmatic API (`removeSingleComposition`).

## [0.6.0] - 2026-02-09
### Breaking Changes
- Rewrote `allOfToOneOf` using a JSONPath-based implementation, replacing the original recursive approach. The public API (`allOfToOneOf` function and CLI command) remains the same, but the internal module path changed from `allOfToOneOf.js` to `allOfToOneOfJsonPath.js`.
- Removed the non-functional `--remove-discriminator-from-base` CLI option and `removeDiscriminatorFromBase` config key. Discriminators are now always removed from base schemas that receive polymorphic wrappers.

### Added
- `--merge-nested-oneof` CLI option for `allof-to-oneof` command to merge nested oneOf schemas by inlining references to schemas that only contain oneOf.
- Extracted `AllOfToOneOfOptions` and `AllOfToOneOfTransform` interfaces into a dedicated `allOfToOneOfInterface.ts` module.
- File-based test infrastructure for `allOfToOneOf` with real-world regression test cases.
- Test for inheritance-only parent schemas (bases not referenced directly in the API).

### Changed
- `allOfToOneOf` now skips creating polymorphic wrapper schemas when the base schema is only used for inheritance and not referenced directly in paths, operations, or other components.
- Updated README documentation to accurately reflect `allof-to-oneof` behavior, options, and Redocly decorator configuration.

### Removed
- Removed the original `allOfToOneOf.ts` implementation.
- Removed the alternative `allOfToOneOfOptimized.ts` implementation.

## [0.5.0] - 2026-01-19
### Added
- Added `mergeNestedOneOf` option to `allOfToOneOf` transformation to optimize oneOf schemas by inlining references to "simple oneOf wrapper" schemas (schemas containing only oneOf, discriminator, and/or description).
- Added file-based test infrastructure to `allOfToOneOf` tests for easier regression testing with real-world examples.

### Changed
- Enhanced `allOfToOneOf` to skip creating polymorphic wrapper schemas when the base schema is only used for inheritance and not referenced directly in the API (paths, operations, or components).
- Updated multiple tests to add explicit API references where polymorphic wrappers should be created, reflecting the new smarter wrapper creation logic.

## [0.4.0] - 2025-12-15
### Added
- Introduced `removeDanglingRefs` (and the `remove-dangling-refs` decorator) so you can drop `$ref`s that point to deleted component schemas during programmatic runs or Redocly bundling.
### Changed
- `removeUnusedSchemas` now builds and reuses an `allOf` reverse map, iterating until the used set stabilizes while honoring `--ignore-parents`, plus the helper now shares a single transitive reference collector.

## [0.3.8] - 2025-12-02
### Changed
- Reimplemented seal functionality
- Test alignment with new implementation 
### Added
- Extra test for seal functionality

## [0.3.7] - 2025-11-28
### Changed
- Fixed OAS with discriminator cleanup
- Refined `allOfToOneOf` tests to assert the new discriminator ownership model.

## [0.3.6] - 2025-11-28
### Added
- Introduced a minimal polymorphic OpenAPI 3.1 example (`examples/polymorphic-minimal.yaml`) showcasing `allOf` inheritance with a discriminator-based base schema.

### Changed
- Extended `allOfToOneOf` to support nested polymorphic bases with their own wrappers, ensuring parent wrappers expose child polymorphic wrappers instead of raw bases.
- Updated reference-rewrite logic to support propert `oneOf` accross full spec.

## [0.3.5] - 2025-11-27
### Changed
- Introduced a template-style sealing pipeline (`SchemaSealerTemplate`, `ComponentSchemaSealer`, `NestedSchemaSealer`) so OpenAPI versus standalone JSON Schema handling share the same core steps while only the normalization/finalization hooks differ.
- Consolidated the `allOf` reference rewrites behind `updateAllOfReferencesWithQuery`, keeping both component-level and nested updates in sync.
- Separated document entry points via explicit handlers (`jsonSchemaSealHandler` vs `openApiSealHandler`) so the core `sealSchema` flow is easier to extend without duplicating context logic.

## [0.3.4] - 2025-11-26
### Fixed
- `sealSchema` no longer blocks `additionalProperties:false` sealing for documents that already target JSON Schema 2020-12 (or OpenAPI 3.1) and therefore support `unevaluatedProperties`; the compatibility guard now only throws when the schema version lacks native `unevaluatedProperties` support.
- Added regression coverage for the JSON Schema 2020-12 scenario to guarantee composition roots still seal correctly using shared fixtures.

## [0.3.2] - 2025-11-25
### Added
- Added compatibility checks in `sealSchema` so sealing with `additionalProperties:false` now raises an error when the document deliberately targets OpenAPI 3.0.x or JSON Schema draft-07 and contains `allOf` references. Users can upgrade with `--uplift` or switch to `unevaluatedProperties` instead.
- Documented the new compatibility rules and JSONPath-based detection in the README.

### Changed
- Added `jsonpath-plus` to runtime helpers (`sealSchema`, `removeUnusedSchemas`, `optimizeAllOfComposition`, `oasUtils`, and related utilities) to more accurately detect `$ref`/`allOf` usages without expensive manual recursion.
- Refactored schema traversal helpers (`schemaTransformUtils`, `removeUnusedSchemas`) to rely on JSONPath value queries with clear fallbacks when necessary.

### Fixed
- Ensured sealing logic reuses JSONPath to detect `allOf` references across the document, preventing unsafe additional-properties sealing on older drafts.

