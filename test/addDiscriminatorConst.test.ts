import { describe, it, expect } from "vitest";
import { addDiscriminatorConst, createConstConstraint, hasConstOrEnumConstraint } from "../src/lib/addDiscriminatorConst.js";
import * as publicApi from "../src/index.js";
import {
  TestDocBuilder,
  objectSchema,
  constraintFragment,
  hasConstraint,
  ref,
  branchesAdmitting,
} from "./testBuilders.js";

type ConstraintKind = "const" | "enum";
type ConstraintValue = string | string[];

function buildDoc(
  parentName: string,
  propertyName: string,
  mapping: Record<string, string>,
  schemas: Record<string, any> = {},
  openapi = "3.1.0"
): any {
  const builder = new TestDocBuilder()
    .withOpenApi(openapi)
    .withParent(parentName, propertyName, mapping);

  for (const [name, schema] of Object.entries(schemas)) {
    builder.withSchema(name, schema);
  }

  return builder.build();
}

function buildMappedHierarchyDoc(includeLeafOnly = false): any {
  const mapping: Record<string, string> = includeLeafOnly
    ? { A: "A", B: "B" }
    : { A: "A", B: "B", C: "C" };

  return buildDoc("A", "@type", mapping, {
    B: includeLeafOnly
      ? objectSchema({ b: { type: "string" } })
      : {
          allOf: [
            { $ref: ref("A") },
            objectSchema({ b: { type: "string" } }),
          ],
        },
    ...(includeLeafOnly
      ? {}
      : {
          C: {
            allOf: [
              { $ref: ref("A") },
              objectSchema({ c: { type: "string" } }),
            ],
          },
        }),
  });
}

const expectSchemaConstraint = (
  doc: any,
  schemaName: string,
  propName: string,
  value: ConstraintValue,
  kind: ConstraintKind,
  present = true
): void => {
  expect(hasConstraint(doc.components.schemas[schemaName], propName, value, kind)).toBe(present);
};

function hasOneOfBranchConstraint(
  schema: any,
  targetRef: string,
  propName: string,
  value: ConstraintValue,
  kind: ConstraintKind
): boolean {
  const values = Array.isArray(value) ? value : [value];
  if (!Array.isArray(schema?.oneOf)) return false;

  return schema.oneOf.some((entry: any) => {
    if (!Array.isArray(entry?.allOf)) return false;
    const hasRef = entry.allOf.some((item: any) => item?.$ref === ref(targetRef));
    if (!hasRef) return false;
    return entry.allOf.some((item: any) =>
      kind === "const"
        ? values.length === 1 && item?.properties?.[propName]?.const === values[0]
        : Array.isArray(item?.properties?.[propName]?.enum) && values.every((entryValue) => item.properties[propName].enum.includes(entryValue))
    );
  });
}

describe("addDiscriminatorConst", () => {
  describe("main function - default placement", () => {
    it("adds const constraints to oneOf branches by default", () => {
      const doc = buildDoc("AnimalOrRef", "@type", { AnimalRef: "AnimalRef", AnimalRefExt: "AnimalRefExt" }, {
        AnimalRef: {
          type: "object",
          allOf: [{ $ref: ref("EntityRef") }],
        },
        EntityRef: objectSchema({ id: { type: "string" } }),
        AnimalRefExt: {
          allOf: [
            { $ref: ref("AnimalRef") },
            objectSchema({ trackingCode: { type: "string" } }),
          ],
        },
      });

      const result = addDiscriminatorConst(doc, { mode: "const" });

      expect(result.schemasUpdated).toBe(1);
      expect(result.constAdded).toBe(2);
      expect(hasOneOfBranchConstraint(doc.components.schemas.AnimalOrRef, "AnimalRef", "@type", "AnimalRef", "const")).toBe(true);
      expect(hasOneOfBranchConstraint(doc.components.schemas.AnimalOrRef, "AnimalRefExt", "@type", "AnimalRefExt", "const")).toBe(true);
      expectSchemaConstraint(doc, "AnimalRef", "@type", "AnimalRef", "const", false);
      expectSchemaConstraint(doc, "AnimalRefExt", "@type", "AnimalRefExt", "const", false);
    });
  });

  describe("createConstConstraint helper", () => {
    it("creates const constraint", () => {
      const constraint = createConstConstraint("type", "cat", "const");
      expect(constraint).toEqual({
        type: "object",
        properties: {
          type: { const: "cat" }
        }
      });
    });

    it("creates enum constraint", () => {
      const constraint = createConstConstraint("type", "dog", "enum");
      expect(constraint).toEqual({
        type: "object",
        properties: {
          type: { enum: ["dog"] }
        }
      });
    });

    it("creates multi-value enum constraint in const mode", () => {
      const constraint = createConstConstraint("type", ["cat", "feline"], "const");
      expect(constraint).toEqual({
        type: "object",
        properties: {
          type: { enum: ["cat", "feline"] }
        }
      });
    });

    it("includes propertyType in const constraint when provided", () => {
      const constraint = createConstConstraint("@type", "cat", "const", "string");
      expect(constraint).toEqual({
        type: "object",
        properties: {
          "@type": { type: "string", const: "cat" }
        }
      });
    });

    it("includes propertyType in enum constraint when provided", () => {
      const constraint = createConstConstraint("@type", "dog", "enum", "string");
      expect(constraint).toEqual({
        type: "object",
        properties: {
          "@type": { type: "string", enum: ["dog"] }
        }
      });
    });

    it("includes propertyType in multi-value enum constraint when provided", () => {
      const constraint = createConstConstraint("@type", ["cat", "feline"], "const", "string");
      expect(constraint).toEqual({
        type: "object",
        properties: {
          "@type": { type: "string", enum: ["cat", "feline"] }
        }
      });
    });
  });

  describe("hasConstOrEnumConstraint helper", () => {
    it("detects const constraint", () => {
      const schema: any = {
        allOf: [
          {
            type: "object",
            properties: {
              type: { const: "cat" }
            }
          }
        ]
      };
      expect(hasConstOrEnumConstraint(schema, "type", "cat")).toBe(true);
    });

    it("detects enum constraint", () => {
      const schema: any = {
        allOf: [
          {
            type: "object",
            properties: {
              type: { enum: ["dog"] }
            }
          }
        ]
      };
      expect(hasConstOrEnumConstraint(schema, "type", "dog")).toBe(true);
    });

    it("detects multi-value enum constraint", () => {
      const schema: any = {
        allOf: [
          {
            type: "object",
            properties: {
              type: { enum: ["cat", "feline"] }
            }
          }
        ]
      };
      expect(hasConstOrEnumConstraint(schema, "type", ["cat", "feline"])).toBe(true);
    });

    it("returns false when no constraint present", () => {
      const schema: any = {
        type: "object",
        properties: {}
      };
      expect(hasConstOrEnumConstraint(schema, "type", "cat")).toBe(false);
    });

    it("returns false when constraint doesn't match value", () => {
      const schema: any = {
        allOf: [
          {
            type: "object",
            properties: {
              type: { const: "cat" }
            }
          }
        ]
      };
      expect(hasConstOrEnumConstraint(schema, "type", "dog")).toBe(false);
    });
  });

  describe("main function - const mode", () => {
    it("adds const constraint to oneOf children", () => {
      const doc = buildDoc("Animal", "type", { cat: "Cat", dog: "Dog" }, {
        Cat: objectSchema({ name: { type: "string" } }),
        Dog: objectSchema({ breed: { type: "string" } }),
      });

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(result.schemasUpdated).toBe(1);
      expect(result.constAdded).toBe(2);
      expect(result.versionUpgraded).toBe(false);
      expect(Array.isArray(doc.components.schemas.Cat.allOf)).toBe(true);
      expect(Array.isArray(doc.components.schemas.Dog.allOf)).toBe(true);
      expectSchemaConstraint(doc, "Cat", "type", "cat", "const");
      expectSchemaConstraint(doc, "Dog", "type", "dog", "const");
    });
  });

  describe("main function - enum mode", () => {
    it("adds enum constraint to oneOf children", () => {
      const doc = buildDoc("Vehicle", "vehicleType", { car: "Car", truck: "Truck" }, {
        Car: objectSchema({ doors: { type: "integer" } }),
        Truck: objectSchema({ capacity: { type: "number" } }),
      });

      const result = addDiscriminatorConst(doc, { mode: "enum", placement: "children" });

      expect(result.schemasUpdated).toBe(1);
      expect(result.constAdded).toBe(2);
      expectSchemaConstraint(doc, "Car", "vehicleType", "car", "enum");
    });
  });

  describe("main function - auto mode", () => {
    it("uses enum for OAS 3.0.x documents", () => {
      const doc = buildDoc("Pet", "petType", { cat: "Cat" }, { Cat: undefined }, "3.0.0");

      const result = addDiscriminatorConst(doc, { mode: "auto", placement: "children" });

      expect(result.constAdded).toBe(1);
      expectSchemaConstraint(doc, "Cat", "petType", "cat", "enum");
    });

    it("uses const for OAS 3.1.x documents", () => {
      const doc = buildDoc("Pet", "petType", { dog: "Dog" }, { Dog: undefined });

      const result = addDiscriminatorConst(doc, { mode: "auto", placement: "children" });

      expect(result.constAdded).toBe(1);
      expectSchemaConstraint(doc, "Dog", "petType", "dog", "const");
    });
  });

  describe("main function - force uplift", () => {
    it("upgrades OAS 3.0.x and emits const in const mode", () => {
      const doc = buildDoc("Pet", "petType", { cat: "Cat" }, { Cat: undefined }, "3.0.0");

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children", forceUplift: true });

      expect(result.versionUpgraded).toBe(true);
      expect(doc.openapi).toBe("3.1.0");
      expectSchemaConstraint(doc, "Cat", "petType", "cat", "const");
    });

    it("falls back to enum in const mode on OAS 3.0.x without uplift", () => {
      const doc = buildDoc("Pet", "petType", { cat: "Cat" }, { Cat: undefined }, "3.0.0");

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(result.versionUpgraded).toBe(false);
      expectSchemaConstraint(doc, "Cat", "petType", "cat", "enum");
    });
  });

  describe("main function - adapt mode", () => {
    it("uses const and upgrades OAS 3.0.x to 3.1.0", () => {
      const doc = buildDoc("Shape", "shapeType", { circle: "Circle" }, { Circle: undefined }, "3.0.0");

      const result = addDiscriminatorConst(doc, { mode: "adapt", placement: "children" });

      expect(result.versionUpgraded).toBe(true);
      expect(doc.openapi).toBe("3.1.0");
      expect(result.constAdded).toBe(1);
      expectSchemaConstraint(doc, "Circle", "shapeType", "circle", "const");
    });

    it("does not upgrade OAS if already 3.1.0", () => {
      const doc = buildDoc("Shape", "shapeType", { square: "Square" }, { Square: undefined });

      const result = addDiscriminatorConst(doc, { mode: "adapt", placement: "children" });

      expect(result.versionUpgraded).toBe(false);
      expect(doc.openapi).toBe("3.1.0");
    });
  });

  describe("main function - partial constraints", () => {
    it("only updates children without existing constraints", () => {
      const doc = buildDoc("Status", "status", { active: "Active", inactive: "Inactive" }, {
        Active: {
          ...objectSchema(),
          allOf: [constraintFragment("status", "active", "const")],
        },
        Inactive: objectSchema(),
      });

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(result.constAdded).toBe(1); // Only Inactive gets updated
      expect(result.schemasUpdated).toBe(1);

      // Active should still have only 1 item in allOf
      expect(doc.components.schemas.Active.allOf.length).toBe(1);

      // Inactive should now have allOf with the constraint
      expect(doc.components.schemas.Inactive.allOf.length).toBe(1);
      expectSchemaConstraint(doc, "Inactive", "status", "inactive", "const");
    });
  });

  describe("main function - exclude", () => {
    for (const placement of ["oneOf-branches", "children"] as const) {
      it(`leaves excluded schemas and their mapped children untouched (${placement})`, () => {
        const doc = new TestDocBuilder()
          .withOpenApi("3.1.0")
          .withParent("Animal", "type", { cat: "Cat" })
          .withParent("Vehicle", "kind", { car: "Car" })
          .withSchema("Cat", objectSchema())
          .withSchema("Car", objectSchema())
          .build();
        const before = JSON.parse(JSON.stringify(doc.components.schemas));

        const result = addDiscriminatorConst(doc, { placement, exclude: ["Vehicle"] });

        expect(result.schemasUpdated).toBe(1);
        expect(result.constAdded).toBe(1);
        expect(doc.components.schemas.Vehicle).toEqual(before.Vehicle);
        expect(doc.components.schemas.Car).toEqual(before.Car);
      });
    }
  });

  describe("public API", () => {
    it("takes only (doc, opts): extra arguments change nothing", () => {
      const build = () => new TestDocBuilder()
        .withOpenApi("3.1.0")
        .withParent("Animal", "type", { cat: "Cat" })
        .withSchema("Cat", objectSchema())
        .build();
      const expected = build();
      addDiscriminatorConst(expected, {});

      const doc = build();
      (publicApi.addDiscriminatorConst as (...args: unknown[]) => unknown)(doc, {}, ["Animal"]);

      expect(publicApi.addDiscriminatorConst.length).toBeLessThanOrEqual(2);
      expect(publicApi).not.toHaveProperty("applyDiscriminatorConst");
      expect(doc).toEqual(expected);
    });
  });

  describe("main function - no changes scenarios", () => {
    it("ignores schema without discriminator", () => {
      const doc: any = {
        components: {
          schemas: {
            Base: {
              oneOf: [
                { $ref: "#/components/schemas/Derived" }
              ]
            },
            Derived: { type: "object" }
          }
        }
      };

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(result.schemasUpdated).toBe(0);
      expect(result.constAdded).toBe(0);
    });

    it("ignores schema with discriminator but no oneOf", () => {
      const doc: any = {
        components: {
          schemas: {
            Base: {
              type: "object",
              discriminator: {
                propertyName: "type",
                mapping: { derived: "#/components/schemas/Derived" }
              }
            },
            Derived: { type: "object" }
          }
        }
      };

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(result.schemasUpdated).toBe(0);
      expect(result.constAdded).toBe(0);
    });

    it("returns empty result for empty doc", () => {
      const doc: any = {};
      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(result.schemasUpdated).toBe(0);
      expect(result.constAdded).toBe(0);
      expect(result.versionUpgraded).toBe(false);
    });

    it("returns zero when all children already have constraints", () => {
      const doc = buildDoc("Animal", "type", { cat: "Cat" }, {
        Cat: {
          ...objectSchema(),
          allOf: [constraintFragment("type", "cat", "const")],
        },
      });

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(result.schemasUpdated).toBe(0);
      expect(result.constAdded).toBe(0);
    });
  });

  describe("main function - edge cases", () => {
    it("handles multiple schemas with discriminators", () => {
      const doc = new TestDocBuilder()
        .withOpenApi("3.1.0")
        .withParent("Animal", "animalType", { cat: "Cat" })
        .withSchema("Cat")
        .withParent("Vehicle", "vehicleType", { car: "Car" })
        .withSchema("Car")
        .build();

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(result.schemasUpdated).toBe(2);
      expect(result.constAdded).toBe(2);
      expectSchemaConstraint(doc, "Cat", "animalType", "cat", "const");
      expectSchemaConstraint(doc, "Car", "vehicleType", "car", "const");
    });

    it("handles invalid refs gracefully", () => {
      const doc: any = {
        openapi: "3.0.0",
        components: {
          schemas: {
            Animal: {
              oneOf: [{ $ref: ref("NonExistent") }],
              discriminator: {
                propertyName: "type",
                mapping: { cat: ref("NonExistent") }
              }
            }
          }
        }
      };

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(result.schemasUpdated).toBe(0);
      expect(result.constAdded).toBe(0);
    });

    it("keeps default behavior when compatibility mode is disabled", () => {
      const doc = buildMappedHierarchyDoc();

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(result.schemasUpdated).toBe(1);
      expect(result.constAdded).toBe(3);
      expectSchemaConstraint(doc, "A", "@type", "A", "const");
      expectSchemaConstraint(doc, "B", "@type", "B", "const");
      expectSchemaConstraint(doc, "C", "@type", "C", "const");
    });

    it("skips mapped allOf parent schemas in compatibility mode", () => {
      const doc = buildMappedHierarchyDoc();

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children", compatibilityMode: true });

      expect(result.schemasUpdated).toBe(1);
      expect(result.constAdded).toBe(2);
      expectSchemaConstraint(doc, "A", "@type", "A", "const", false);
      expectSchemaConstraint(doc, "B", "@type", "B", "const");
      expectSchemaConstraint(doc, "C", "@type", "C", "const");
    });

    it("does not skip mapped schema when no mapped child composes it", () => {
      const doc = buildMappedHierarchyDoc(true);

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children", compatibilityMode: true });

      expect(result.schemasUpdated).toBe(1);
      expect(result.constAdded).toBe(2);
      expectSchemaConstraint(doc, "A", "@type", "A", "const");
      expectSchemaConstraint(doc, "B", "@type", "B", "const");
    });

    it("uses a consolidated enum for multiple values on the same child schema", () => {
      const doc = buildDoc("Pet", "petType", { cat: "Cat", feline: "Cat", dog: "Dog" }, { Cat: undefined, Dog: undefined });

      const result = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(result.schemasUpdated).toBe(1);
      expect(result.constAdded).toBe(2);
      expectSchemaConstraint(doc, "Cat", "petType", ["cat", "feline"], "enum");
      expectSchemaConstraint(doc, "Dog", "petType", "dog", "const");
    });

    it("uses a consolidated enum for multiple values on the same oneOf branch", () => {
      const doc = buildDoc("Pet", "petType", { cat: "Cat", feline: "Cat", dog: "Dog" }, { Cat: undefined, Dog: undefined });

      const result = addDiscriminatorConst(doc, { mode: "const" });

      expect(result.schemasUpdated).toBe(1);
      expect(result.constAdded).toBe(2);
      expect(hasOneOfBranchConstraint(doc.components.schemas.Pet, "Cat", "petType", ["cat", "feline"], "enum")).toBe(true);
      expect(hasOneOfBranchConstraint(doc.components.schemas.Pet, "Dog", "petType", "dog", "const")).toBe(true);
    });

    it("is idempotent for grouped discriminator mappings", () => {
      const doc = buildDoc("Pet", "petType", { cat: "Cat", feline: "Cat" }, { Cat: undefined });

      const first = addDiscriminatorConst(doc, { mode: "const", placement: "children" });
      const second = addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      expect(first.constAdded).toBe(1);
      expect(second.constAdded).toBe(0);
      expect(doc.components.schemas.Cat.allOf).toHaveLength(1);
      expectSchemaConstraint(doc, "Cat", "petType", ["cat", "feline"], "enum");
    });
  });

  describe("nested unions", () => {
    // Animal's union has PetUnion as a branch; PetUnion discriminates on the same property
    // and admits Pet, Cat and Dog. Animal's mapping still names Pet directly.
    function nestedUnionDoc(petUnionProperty = "type"): any {
      return {
        openapi: "3.1.0",
        components: {
          schemas: {
            Animal: {
              oneOf: [{ $ref: ref("Bird") }, { $ref: ref("PetUnion") }],
              discriminator: { propertyName: "type", mapping: { Bird: ref("Bird"), Pet: ref("Pet") } },
            },
            PetUnion: {
              oneOf: [{ $ref: ref("Pet") }, { $ref: ref("Cat") }, { $ref: ref("Dog") }],
              discriminator: {
                propertyName: petUnionProperty,
                mapping: { Pet: ref("Pet"), Cat: ref("Cat"), Dog: ref("Dog") },
              },
            },
            Pet: objectSchema({ type: { type: "string" } }),
            Bird: objectSchema({ type: { type: "string" } }),
            Cat: { allOf: [{ $ref: ref("Pet") }, objectSchema({ lives: { type: "integer" } })] },
            Dog: { allOf: [{ $ref: ref("Pet") }, objectSchema({ bark: { type: "number" } })] },
          },
        },
      };
    }

    it("does not add a branch for a value a nested union already admits (oneOf-branches)", () => {
      const doc = nestedUnionDoc();

      addDiscriminatorConst(doc);

      expect(doc.components.schemas.Animal.oneOf).toHaveLength(2);
      expect(doc.components.schemas.Animal.oneOf[1]).toEqual({ $ref: ref("PetUnion") });
      for (const value of ["Bird", "Pet", "Cat", "Dog"]) {
        expect(branchesAdmitting(doc, "Animal", "type", value), `Animal: ${value}`).toBe(1);
      }
    });

    it("leaves a branch pointing at a nested union unconstrained when the mapping targets it (oneOf-branches)", () => {
      const doc = nestedUnionDoc();
      doc.components.schemas.Animal.discriminator.mapping.Pet = ref("PetUnion");

      addDiscriminatorConst(doc);

      expect(doc.components.schemas.Animal.oneOf[1]).toEqual({ $ref: ref("PetUnion") });
      for (const value of ["Bird", "Pet", "Cat", "Dog"]) {
        expect(branchesAdmitting(doc, "Animal", "type", value), `Animal: ${value}`).toBe(1);
      }
    });

    // A nested union covers a value only if its own mapping maps that value to the same schema
    // and it gets constrained itself. Otherwise the outer union still needs a constrained branch.
    for (const [openapi, keyword] of [["3.0.3", "enum"], ["3.1.0", "const"]] as const) {
      // Animal: Bird | PetUnion, mapping { Bird, Cat, Dog }; PetUnion: Cat | Dog
      const petUnionDoc = (petUnionMapping?: Record<string, string>, animalMapping: Record<string, string> = { Bird: "Bird", Cat: "Cat", Dog: "Dog" }): any => ({
        openapi,
        components: {
          schemas: {
            Animal: {
              oneOf: [{ $ref: ref("Bird") }, { $ref: ref("PetUnion") }],
              discriminator: {
                propertyName: "type",
                mapping: Object.fromEntries(Object.entries(animalMapping).map(([value, name]) => [value, ref(name)])),
              },
            },
            PetUnion: {
              oneOf: [{ $ref: ref("Cat") }, { $ref: ref("Dog") }],
              discriminator: {
                propertyName: "type",
                ...(petUnionMapping && {
                  mapping: Object.fromEntries(Object.entries(petUnionMapping).map(([value, name]) => [value, ref(name)])),
                }),
              },
            },
            Bird: objectSchema({ type: { type: "string" } }),
            Cat: objectSchema({ type: { type: "string" } }),
            Dog: objectSchema({ type: { type: "string" } }),
          },
        },
      });

      const expectAnimalAdmitsOnce = (doc: any): void => {
        for (const value of Object.keys(doc.components.schemas.Animal.discriminator.mapping)) {
          expect(branchesAdmitting(doc, "Animal", "type", value), `Animal: ${value}`).toBe(1);
        }
        expect(JSON.stringify(doc)).not.toContain(keyword === "enum" ? '"const"' : '"enum"');
      };

      it(`adds a branch when the nested union has no mapping of its own (${openapi})`, () => {
        const doc = petUnionDoc();

        addDiscriminatorConst(doc);

        expect(hasOneOfBranchConstraint(doc.components.schemas.Animal, "Cat", "type", "Cat", keyword)).toBe(true);
        expect(hasOneOfBranchConstraint(doc.components.schemas.Animal, "Dog", "type", "Dog", keyword)).toBe(true);
        expectAnimalAdmitsOnce(doc);
      });

      it(`adds a branch when the nested union maps the schema under another value (${openapi})`, () => {
        const doc = petUnionDoc({ Cat: "Cat", Dog: "Dog" }, { Bird: "Bird", cat: "Cat" });

        addDiscriminatorConst(doc);

        expect(hasOneOfBranchConstraint(doc.components.schemas.Animal, "Cat", "type", "cat", keyword)).toBe(true);
        expectAnimalAdmitsOnce(doc);
      });

      it(`adds a branch when the nested union is excluded (${openapi})`, () => {
        const doc = petUnionDoc({ Cat: "Cat", Dog: "Dog" }, { Bird: "Bird", Cat: "Cat" });

        addDiscriminatorConst(doc, { exclude: ["PetUnion"] });

        expect(doc.components.schemas.PetUnion.oneOf).toEqual([{ $ref: ref("Cat") }, { $ref: ref("Dog") }]);
        expectAnimalAdmitsOnce(doc);
      });

      // Animal: Mammal | Fish maps { Lion, Dog, Fish }; Mammal: Feline | Dog maps only Dog;
      // Feline: Lion | Tiger maps { Lion, Tiger }. Mammal has no entry for Lion, but admits
      // it through Feline, so Animal needs no Lion branch of its own.
      const felineDoc = (felineMapping?: Record<string, string>): any => {
        const toRefs = (mapping: Record<string, string>) =>
          Object.fromEntries(Object.entries(mapping).map(([value, name]) => [value, ref(name)]));
        return {
          openapi,
          components: {
            schemas: {
              Animal: {
                oneOf: [{ $ref: ref("Mammal") }, { $ref: ref("Fish") }],
                discriminator: { propertyName: "type", mapping: toRefs({ Lion: "Lion", Dog: "Dog", Fish: "Fish" }) },
              },
              Mammal: {
                oneOf: [{ $ref: ref("Feline") }, { $ref: ref("Dog") }],
                discriminator: { propertyName: "type", mapping: toRefs({ Dog: "Dog" }) },
              },
              Feline: {
                oneOf: [{ $ref: ref("Lion") }, { $ref: ref("Tiger") }],
                discriminator: { propertyName: "type", ...(felineMapping && { mapping: toRefs(felineMapping) }) },
              },
              ...Object.fromEntries(["Lion", "Tiger", "Dog", "Fish"].map(name => [name, objectSchema({ type: { type: "string" } })])),
            },
          },
        };
      };

      it(`relies on a nested union for a value it admits through its own nested union (${openapi})`, () => {
        const doc = felineDoc({ Lion: "Lion", Tiger: "Tiger" });

        addDiscriminatorConst(doc);

        expect(doc.components.schemas.Animal.oneOf.filter((entry: any) => entry.$ref === undefined)).toEqual([
          { allOf: [{ $ref: ref("Fish") }, constraintFragment("type", "Fish", keyword)] },
        ]);
        expectAnimalAdmitsOnce(doc);
      });

      it(`adds a branch when the union reached through a nested union is not constrained (${openapi})`, () => {
        for (const [doc, opts] of [[felineDoc(), {}], [felineDoc({ Lion: "Lion", Tiger: "Tiger" }), { exclude: ["Feline"] }]] as const) {
          addDiscriminatorConst(doc, opts);

          expect(hasOneOfBranchConstraint(doc.components.schemas.Animal, "Lion", "type", "Lion", keyword)).toBe(true);
          expectAnimalAdmitsOnce(doc);
        }
      });
    }

    it("does not write constraints into a nested union (children)", () => {
      const doc = nestedUnionDoc();
      doc.components.schemas.Animal.discriminator.mapping.Pet = ref("PetUnion");

      addDiscriminatorConst(doc, { placement: "children", compatibilityMode: true });

      // This only checks where constraints go. PetUnion maps Pet next to Pet's own subtypes,
      // so children placement can't make it exclusive (Cat and Dog inherit Pet's constraint):
      // https://github.com/Amartus/oas-utils/issues/10
      // Constraining PetUnion to "Pet" would reject Cat and Dog wherever PetUnion is used
      expect(doc.components.schemas.PetUnion.allOf).toBeUndefined();
      expectSchemaConstraint(doc, "Bird", "type", "Bird", "const");
      expectSchemaConstraint(doc, "Cat", "type", "Cat", "const");
    });

    it("still constrains a nested union that discriminates on another property", () => {
      const doc = nestedUnionDoc("petType");
      doc.components.schemas.Animal.discriminator.mapping.Pet = ref("PetUnion");

      addDiscriminatorConst(doc);

      expect(hasOneOfBranchConstraint(doc.components.schemas.Animal, "PetUnion", "type", "Pet", "const")).toBe(true);
    });
  });

  describe("discriminator property type propagation", () => {
    it("includes type in children constraint when discriminator property has a type in parent schema", () => {
      const doc: any = {
        openapi: "3.1.0",
        components: {
          schemas: {
            Animal: {
              oneOf: [{ $ref: ref("Cat") }, { $ref: ref("Dog") }],
              discriminator: {
                propertyName: "@type",
                mapping: { cat: ref("Cat"), dog: ref("Dog") },
              },
              type: "object",
              properties: {
                "@type": { type: "string" },
              },
            },
            Cat: objectSchema({ name: { type: "string" } }),
            Dog: objectSchema({ breed: { type: "string" } }),
          },
        },
      };

      addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      const catConstraint = doc.components.schemas.Cat.allOf.find(
        (item: any) => item?.properties?.["@type"] !== undefined
      );
      expect(catConstraint?.properties["@type"]).toEqual({ type: "string", const: "cat" });
    });

    it("includes type in oneOf-branches constraint when discriminator property has a type", () => {
      const doc: any = {
        openapi: "3.1.0",
        components: {
          schemas: {
            Animal: {
              oneOf: [{ $ref: ref("Cat") }, { $ref: ref("Dog") }],
              discriminator: {
                propertyName: "@type",
                mapping: { cat: ref("Cat"), dog: ref("Dog") },
              },
              type: "object",
              properties: {
                "@type": { type: "string" },
              },
            },
            Cat: objectSchema({ name: { type: "string" } }),
            Dog: objectSchema({ breed: { type: "string" } }),
          },
        },
      };

      addDiscriminatorConst(doc, { mode: "const" });

      const animalSchema = doc.components.schemas.Animal;
      const catEntry = animalSchema.oneOf.find(
        (entry: any) => Array.isArray(entry?.allOf) && entry.allOf.some((item: any) => item?.$ref === ref("Cat"))
      );
      const catConstraint = catEntry?.allOf.find((item: any) => item?.properties?.["@type"] !== undefined);
      expect(catConstraint?.properties["@type"]).toEqual({ type: "string", const: "cat" });
    });

    it("does not include type when discriminator property has no type defined", () => {
      const doc = buildDoc("Animal", "@type", { cat: "Cat", dog: "Dog" }, {
        Cat: objectSchema({ name: { type: "string" } }),
        Dog: objectSchema({ breed: { type: "string" } }),
      });

      addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      const catConstraint = doc.components.schemas.Cat.allOf.find(
        (item: any) => item?.properties?.["@type"] !== undefined
      );
      expect(catConstraint?.properties["@type"]).not.toHaveProperty("type");
      expect(catConstraint?.properties["@type"]).toEqual({ const: "cat" });
    });

    it("resolves discriminator property type from allOf member in parent schema", () => {
      const doc: any = {
        openapi: "3.1.0",
        components: {
          schemas: {
            Animal: {
              allOf: [
                {
                  type: "object",
                  properties: { "@type": { type: "string" } },
                },
              ],
              oneOf: [{ $ref: ref("Cat") }],
              discriminator: {
                propertyName: "@type",
                mapping: { cat: ref("Cat") },
              },
            },
            Cat: objectSchema({ name: { type: "string" } }),
          },
        },
      };

      addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      const catConstraint = doc.components.schemas.Cat.allOf.find(
        (item: any) => item?.properties?.["@type"] !== undefined
      );
      expect(catConstraint?.properties["@type"]).toEqual({ type: "string", const: "cat" });
    });

    it("resolves discriminator property type by following $ref chain in allOf ancestry", () => {
      // Animal has no properties; AnimalBase is referenced via allOf->$ref and carries the type
      // BaseEntity is referenced from AnimalBase via allOf->$ref and carries the "@type" definition
      const doc: any = {
        openapi: "3.1.0",
        components: {
          schemas: {
            BaseEntity: {
              type: "object",
              properties: { "@type": { type: "string" } },
            },
            AnimalBase: {
              allOf: [{ $ref: ref("BaseEntity") }],
              type: "object",
            },
            Animal: {
              allOf: [{ $ref: ref("AnimalBase") }],
              oneOf: [{ $ref: ref("Cat") }],
              discriminator: {
                propertyName: "@type",
                mapping: { cat: ref("Cat") },
              },
            },
            Cat: objectSchema({ name: { type: "string" } }),
          },
        },
      };

      addDiscriminatorConst(doc, { mode: "const", placement: "children" });

      const catConstraint = doc.components.schemas.Cat.allOf.find(
        (item: any) => item?.properties?.["@type"] !== undefined
      );
      expect(catConstraint?.properties["@type"]).toEqual({ type: "string", const: "cat" });
    });

    it("is cycle-safe when schemas form a circular allOf reference", () => {
      const doc: any = {
        openapi: "3.1.0",
        components: {
          schemas: {
            A: {
              allOf: [{ $ref: ref("B") }],
              oneOf: [{ $ref: ref("Cat") }],
              discriminator: {
                propertyName: "@type",
                mapping: { cat: ref("Cat") },
              },
            },
            B: {
              allOf: [{ $ref: ref("A") }],
              type: "object",
            },
            Cat: objectSchema({ name: { type: "string" } }),
          },
        },
      };

      // Must not throw or hang; no type found so constraint should have no type field
      expect(() => addDiscriminatorConst(doc, { mode: "const", placement: "children" })).not.toThrow();
      const catConstraint = doc.components.schemas.Cat.allOf?.find(
        (item: any) => item?.properties?.["@type"] !== undefined
      );
      expect(catConstraint?.properties["@type"]).toEqual({ const: "cat" });
    });
  });
});
