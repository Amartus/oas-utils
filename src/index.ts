export * from './lib/removeUnusedSchemas.js';
export * from './lib/removeFromOneOfByName.js';
export * from './lib/optimizeAllOfComposition.js';
export * from './lib/allOfToOneOfJsonPath.js';
export * from './lib/sealSchema.js';
export * from './lib/oasUtils.js';
export * from './lib/cleanupDiscriminatorMappings.js';
export * from './lib/schemaTransformUtils.js';
export * from './lib/removeDanglingRefs.js';
export * from './lib/removeSingleComposition.js';
export * from './lib/patternMatching.js';
export * from './lib/inlineSchema.js';
// Named, so that applyDiscriminatorConst (internal, used by allOfToOneOf) stays out of the public API
export { addDiscriminatorConst, createConstConstraint, hasConstOrEnumConstraint } from './lib/addDiscriminatorConst.js';
export type { AddDiscriminatorConstOptions, AddDiscriminatorConstResult, ConstMode, ConstPlacement, Construct } from './lib/addDiscriminatorConst.js';
