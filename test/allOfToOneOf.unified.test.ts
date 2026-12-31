import { describe, it, expect } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { AllOfToOneOfTransform } from "../src/lib/allOfToOneOfInterface.js";
import { allOfToOneOf } from "../src/lib/allOfToOneOfJsonPath.js";
import { addDiscriminatorConst } from "../src/lib/addDiscriminatorConst.js";
import { testSchemas } from "./schemaLoader.js";
import { branchesAdmitting, createDoc, objectSchema, oneOfRefs, ref } from "./testBuilders.js";

async function loadYaml(file: string): Promise<any> {
  const raw = await fs.readFile(file, "utf8");
  return YAML.parse(raw);
}

function deepClone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x));
}

function discriminatorSchema(
  propertyName: string,
  mapping: Record<string, string>,
  extra: Record<string, any> = {}
): any {
  return {
    type: "object",
    ...extra,
    discriminator: {
      propertyName,
      mapping: Object.fromEntries(Object.entries(mapping).map(([key, schemaName]) => [key, ref(schemaName)])),
    },
  };
}

function allOfChild(parentName: string, properties: Record<string, any> = {}, extra: Record<string, any> = {}): any {
  return {
    allOf: [{ $ref: ref(parentName) }, objectSchema(properties)],
    ...extra,
  };
}

function jsonResponsePath(pathName: string, schemaName: string, description = "ok"): Record<string, any> {
  return {
    [pathName]: {
      get: {
        responses: {
          "200": {
            description,
            content: {
              "application/json": {
                schema: { $ref: ref(schemaName) },
              },
            },
          },
        },
      },
    },
  };
}

/** The $ref a oneOf branch points to, whether bare or wrapped as allOf: [$ref, constraint]. */
function branchRef(entry: any): string | undefined {
  return entry?.$ref ?? entry?.allOf?.find((item: any) => typeof item?.$ref === "string")?.$ref;
}

/** The const/enum constraints on a property found in a schema's own allOf items. */
function constraintsOn(schema: any, propName: string): any[] {
  return (schema?.allOf ?? [])
    .map((item: any) => item?.properties?.[propName])
    .filter((prop: any) => prop && ("const" in prop || "enum" in prop));
}

/** How many const/enum constraints on a property admit a value, anywhere in the component schemas. */
function constraintCount(doc: any, propName: string, value: string): number {
  let count = 0;
  const visit = (node: any): void => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    const prop = node.properties?.[propName];
    if (prop?.const === value || (Array.isArray(prop?.enum) && prop.enum.includes(value))) count++;
    Object.values(node).forEach(visit);
  };
  visit(doc.components.schemas);
  return count;
}

/**
 * Deep equality comparison that ignores:
 * - Object key order
 * - Array element order (treats arrays as sets)
 */
function deepEqualUnordered(a: any, b: any, path: string = "root"): { equal: boolean; diffs: string[] } {
  const diffs: string[] = [];

  function compare(a: any, b: any, currentPath: string): boolean {
    // Handle primitives and null
    if (a === b) return true;
    if (a == null || b == null) {
      diffs.push(`${currentPath}: null mismatch - actual: ${JSON.stringify(a)}, expected: ${JSON.stringify(b)}`);
      return false;
    }
    if (typeof a !== typeof b) {
      diffs.push(`${currentPath}: type mismatch - actual: ${typeof a}, expected: ${typeof b}`);
      return false;
    }

    // Handle arrays - treat as sets (order-insensitive)
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) {
        diffs.push(`${currentPath}: array length mismatch - actual: ${a.length}, expected: ${b.length}`);
        return false;
      }

      // For each element in a, find a matching element in b
      const bMatched = new Set<number>();
      const unmatchedA: any[] = [];
      for (let i = 0; i < a.length; i++) {
        const aItem = a[i];
        let found = false;
        const startDiffCount = diffs.length;
        for (let j = 0; j < b.length; j++) {
          if (!bMatched.has(j)) {
            const result = compare(aItem, b[j], `${currentPath}[${i}]`);
            if (result) {
              bMatched.add(j);
              found = true;
              // Clear any diffs that were added during failed comparison attempts
              diffs.splice(startDiffCount);
              break;
            }
          }
        }
        if (!found) {
          unmatchedA.push(aItem);
        }
      }

      if (unmatchedA.length > 0) {
        diffs.push(`${currentPath}: unmatched array elements in actual: ${JSON.stringify(unmatchedA, null, 2)}`);
        const unmatchedB = b.filter((_: any, i: number) => !bMatched.has(i));
        if (unmatchedB.length > 0) {
          diffs.push(`${currentPath}: unmatched array elements in expected: ${JSON.stringify(unmatchedB, null, 2)}`);
        }
        return false;
      }

      return true;
    }

    // Handle objects (key order-insensitive)
    if (typeof a === 'object' && typeof b === 'object') {
      const aKeys = Object.keys(a).sort();
      const bKeys = Object.keys(b).sort();

      const missingInB = aKeys.filter(k => !bKeys.includes(k));
      const missingInA = bKeys.filter(k => !aKeys.includes(k));

      if (missingInB.length > 0) {
        diffs.push(`${currentPath}: keys in actual but not in expected: ${missingInB.join(", ")}`);
      }
      if (missingInA.length > 0) {
        diffs.push(`${currentPath}: keys in expected but not in actual: ${missingInA.join(", ")}`);
      }

      if (aKeys.length !== bKeys.length) return false;

      let allMatch = true;
      for (const key of aKeys) {
        if (!compare(a[key], b[key], `${currentPath}.${key}`)) {
          allMatch = false;
        }
      }

      return allMatch;
    }

    diffs.push(`${currentPath}: value mismatch - actual: ${JSON.stringify(a)}, expected: ${JSON.stringify(b)}`);
    return false;
  }

  const equal = compare(a, b, path);
  return { equal, diffs };
}

/**
 * Parametrized test suite - runs the same tests for all three implementations.
 * Each test receives the transform function as a parameter.
 */
const implementations: Array<{ name: string; transform: AllOfToOneOfTransform }> = [
  { name: "jsonpath", transform: allOfToOneOf },
];

describe.each(implementations)("allOfToOneOf ($name implementation)", ({ name, transform }) => {

  describe("file-based tests", () => {
    const cases = [
      "foo-fvo-res",
      "merge-nested-oneof",
      "nested-oneof-discriminators",
      "nested-oneof-discriminators-sametypedisc",
      "existing-oneof-discriminator-const-compat",
    ];

    for (const testCase of cases) {
      it(`${testCase} - matches expected output`, async () => {
        const __dirname = path.dirname(fileURLToPath(import.meta.url));
        const base = path.resolve(__dirname, "resources", `${testCase}`);
        const inputPath = base + ".input.yaml";
        const expectedPath = base + ".expected.yaml";

        const input = await loadYaml(inputPath);
        const expected = await loadYaml(expectedPath);

        let options: any = undefined;
        try {
          const optsRaw = await fs.readFile(base + ".options.json", "utf8");
          options = JSON.parse(optsRaw);
        } catch { }

        const result = transform(deepClone(input), options);
        const comparison = deepEqualUnordered(result, expected);

        if (!comparison.equal) {
          console.log(`\n❌ Test failed: ${testCase}`);
          console.log(`\n📋 Differences found (${comparison.diffs.length}):`);
          comparison.diffs.forEach((diff, i) => console.log(`  ${i + 1}. ${diff}`));
          console.log(`\n📄 Full actual result:\n${JSON.stringify(result, null, 2)}`);
          console.log(`\n📄 Full expected result:\n${JSON.stringify(expected, null, 2)}`);
        }

        expect(comparison.equal, `Differences:\n${comparison.diffs.join('\n')}`).toBe(true);
      });
    }

    it("nested-oneof-discriminators-sametypedisc - with addDiscriminatorConst: false", async () => {
      const __dirname = path.dirname(fileURLToPath(import.meta.url));
      const base = path.resolve(__dirname, "resources", "nested-oneof-discriminators-sametypedisc");
      const inputPath = base + ".input.yaml";
      const expectedPath = base + ".noconst.expected.yaml";

      const input = await loadYaml(inputPath);
      const expected = await loadYaml(expectedPath);

      const result = transform(deepClone(input), { addDiscriminatorConst: false });
      const comparison = deepEqualUnordered(result, expected);

      if (!comparison.equal) {
        console.log(`\n❌ Test failed: nested-oneof-discriminators-sametypedisc (noconst)`);
        console.log(`\n📋 Differences found (${comparison.diffs.length}):`);
        comparison.diffs.forEach((diff, i) => console.log(`  ${i + 1}. ${diff}`));
        console.log(`\n📄 Full actual result:\n${JSON.stringify(result, null, 2)}`);
        console.log(`\n📄 Full expected result:\n${JSON.stringify(expected, null, 2)}`);
      }

      expect(comparison.equal, `Differences:\n${comparison.diffs.join('\n')}`).toBe(true);
    });

    it("nested-oneof-discriminators - with discriminatorConstPlacement: children", async () => {
      const __dirname = path.dirname(fileURLToPath(import.meta.url));
      const base = path.resolve(__dirname, "resources", "nested-oneof-discriminators");
      const inputPath = base + ".input.yaml";
      const expectedPath = base + ".children.expected.yaml";

      const input = await loadYaml(inputPath);
      const expected = await loadYaml(expectedPath);

      const result = transform(deepClone(input), { discriminatorConstPlacement: "children" });
      const comparison = deepEqualUnordered(result, expected);

      if (!comparison.equal) {
        console.log(`\n❌ Test failed: nested-oneof-discriminators (children)`);
        console.log(`\n📋 Differences found (${comparison.diffs.length}):`);
        comparison.diffs.forEach((diff, i) => console.log(`  ${i + 1}. ${diff}`));
        console.log(`\n📄 Full actual result:\n${JSON.stringify(result, null, 2)}`);
        console.log(`\n📄 Full expected result:\n${JSON.stringify(expected, null, 2)}`);
      }

      expect(comparison.equal, `Differences:\n${comparison.diffs.join('\n')}`).toBe(true);
    });

    for (const testCase of ["extensible-allof-nested-discriminators", "extensible-only-allof-to-oneof"]) {
      it(`${testCase} - with addDiscriminatorConst: false and mergeNestedOneOf: true`, async () => {
        const __dirname = path.dirname(fileURLToPath(import.meta.url));
        const base = path.resolve(__dirname, "resources", testCase);
        const inputPath = base + ".input.yaml";
        const expectedPath = base + ".mergeOneOf.expected.yaml";

        const input = await loadYaml(inputPath);
        const expected = await loadYaml(expectedPath);

        const result = transform(deepClone(input), { addDiscriminatorConst: false, mergeNestedOneOf: true });
        const comparison = deepEqualUnordered(result, expected);

        if (!comparison.equal) {
          console.log(`\n❌ Test failed: ${testCase} (mergeOneOf)`);
          console.log(`\n📋 Differences found (${comparison.diffs.length}):`);
          comparison.diffs.forEach((diff, i) => console.log(`  ${i + 1}. ${diff}`));
          console.log(`\n📄 Full actual result:\n${JSON.stringify(result, null, 2)}`);
          console.log(`\n📄 Full expected result:\n${JSON.stringify(expected, null, 2)}`);
        }

        expect(comparison.equal, `Differences:\n${comparison.diffs.join('\n')}`).toBe(true);
      });
    }



    it("does not uplift when children have different discriminator property names", async () => {
      const doc: any = createDoc({
        openapi: "3.0.0",
        schemas: {
          Animal: {
            ...discriminatorSchema("kind", { Cat: "CatPolymorphic", Bird: "BirdPolymorphic" }),
            oneOf: oneOfRefs("CatPolymorphic", "BirdPolymorphic"),
          },
          CatPolymorphic: {
            ...discriminatorSchema("catType", { Domestic: "DomesticCat", Wild: "WildCat" }),
            oneOf: oneOfRefs("DomesticCat", "WildCat"),
          },
          BirdPolymorphic: {
            ...discriminatorSchema("birdType", { Sparrow: "Sparrow", Eagle: "Eagle" }),
            oneOf: oneOfRefs("Sparrow", "Eagle"),
          },
          DomesticCat: objectSchema({ name: { type: "string" } }),
          WildCat: objectSchema({ habitat: { type: "string" } }),
          Sparrow: objectSchema({ chirp: { type: "string" } }),
          Eagle: objectSchema({ wingspan: { type: "number" } }),
        },
      });

      const result = transform(deepClone(doc), { mergeNestedOneOf: true });

      // Animal should NOT merge children because they use different discriminator property names
      expect(result.components.schemas.Animal.oneOf).toHaveLength(2);
      expect(result.components.schemas.Animal.oneOf[0].$ref).toBe("#/components/schemas/CatPolymorphic");
      expect(result.components.schemas.Animal.oneOf[1].$ref).toBe("#/components/schemas/BirdPolymorphic");

      // Animal discriminator should remain unchanged since no merge happened
      expect(result.components.schemas.Animal.discriminator.propertyName).toBe("kind");

      // Child wrappers should still exist with their original structure
      expect(result.components.schemas.CatPolymorphic.oneOf).toHaveLength(2);
      expect(result.components.schemas.CatPolymorphic.discriminator.propertyName).toBe("catType");
      expect(result.components.schemas.BirdPolymorphic.oneOf).toHaveLength(2);
      expect(result.components.schemas.BirdPolymorphic.discriminator.propertyName).toBe("birdType");
    });
  });

  it("converts allOf + discriminator to oneOf + discriminator with constrained branches", () => {
    const doc: any = createDoc({
      schemas: {
        Animal: testSchemas.animalWithDiscriminator({
          Cat: ref("Cat"),
          Dog: ref("Dog"),
        }),
        Cat: testSchemas.catSpecialized(),
        Dog: testSchemas.dogSpecialized(),
        Human: {
          ...objectSchema({
            id: { type: "string", example: "h1", description: "Unique identifier for the human" },
            name: { type: "string", example: "Alex Johnson" },
            age: { type: "integer", minimum: 0, example: 32 },
            pets: {
              type: "array",
              description: "Array of animals (polymorphic via discriminator)",
              items: { $ref: ref("Animal") },
            },
          }),
          required: ["id", "name"],
          description: "A human who may own zero or more pets",
        },
      },
    });

    const result = transform(deepClone(doc));

    expect(result.components.schemas.AnimalPolymorphic).toBeDefined();
    expect(result.components.schemas.AnimalPolymorphic.oneOf).toHaveLength(2);
    expect(result.components.schemas.AnimalPolymorphic.discriminator.propertyName).toBe("type");
    const branches = result.components.schemas.AnimalPolymorphic.oneOf;
    expect(branches.map(branchRef)).toEqual([ref("Cat"), ref("Dog")]);
    expect(constraintsOn(branches[0], "type")).toEqual([{ enum: ["Cat"] }]);
    expect(constraintsOn(branches[1], "type")).toEqual([{ enum: ["Dog"] }]);
    expect(result.components.schemas.Cat).toEqual(doc.components.schemas.Cat);
    expect(result.components.schemas.Dog).toEqual(doc.components.schemas.Dog);
    expect(result.components.schemas.Human.properties.pets.items.$ref).toBe("#/components/schemas/AnimalPolymorphic");
    expect(result.components.schemas.Animal.discriminator).toBeUndefined();
  });

  it("adds discriminator consts correctly for A/B/C allOf hierarchy", () => {
    const doc: any = createDoc({
      openapi: "3.0.0",
      paths: jsonResponsePath("/a", "A", "Returns A polymorphic"),
      schemas: {
        A: discriminatorSchema("@type", { A: "A", B: "B", C: "C" }, {
          properties: {
            "@type": { type: "string" },
            id: { type: "string" },
          },
        }),
        B: allOfChild("A", { bProp: { type: "string" } }),
        C: allOfChild("A", { cProp: { type: "string" } }),
      },
    });

    const result = transform(deepClone(doc), {
      addDiscriminatorConst: true,
      addDiscriminatorConstToExistingOneOf: true,
    });

    // Wrapper should be generated because A is referenced from paths
    expect(result.components.schemas.APolymorphic).toBeDefined();
    expect(result.components.schemas.AOneOf).toBeUndefined();

    // Parent discriminator is removed after transformation
    expect(result.components.schemas.A.discriminator).toBeUndefined();

    // A self-mapping keeps pointing at A; like B and C, its branch carries the
    // constraint (enum, because the document is OpenAPI 3.0.0), exactly once
    const aPolymorphic = result.components.schemas.APolymorphic;
    expect(aPolymorphic.discriminator.mapping.A).toBe(ref("A"));
    expect(aPolymorphic.oneOf.map(branchRef)).toEqual([ref("A"), ref("B"), ref("C")]);
    expect(aPolymorphic.oneOf.map((branch: any) => constraintsOn(branch, "@type"))).toEqual([
      [{ enum: ["A"] }],
      [{ enum: ["B"] }],
      [{ enum: ["C"] }],
    ]);

    // Specializations are left unchanged
    expect(result.components.schemas.B).toEqual(doc.components.schemas.B);
    expect(result.components.schemas.C).toEqual(doc.components.schemas.C);

    // If any Core variant exists (e.g. from future composition steps),
    // keep this assertion resilient and verify no duplicate A const is added there.
    if (result.components.schemas.ACore) {
      const aCoreAllOf = result.components.schemas.ACore.allOf;
      const aCoreHasAConst = Array.isArray(aCoreAllOf)
        ? aCoreAllOf.some((item: any) => item?.properties?.["@type"]?.const === "A")
        : false;
      expect(aCoreHasAConst).toBe(false);
    }
  });

  it("converts vehicle hierarchy with commercial vehicle references", () => {
    const doc: any = createDoc({
      openapi: "3.0.0",
      paths: jsonResponsePath("/dealership", "Dealership", "Returns dealership"),
      schemas: {
        Vehicle: discriminatorSchema("type", { Car: "Car", Bike: "Bike", ElectricCar: "ElectricCar" }, {
          properties: { id: { type: "string" }, type: { type: "string" } },
        }),
        Car: allOfChild("Vehicle", { seatingCapacity: { type: "number" } }, {
          discriminator: {
            propertyName: "type",
            mapping: {
              Car: ref("Car"),
              ElectricCar: ref("ElectricCar"),
              CommercialCar: ref("CommercialCar"),
            },
          },
        }),
        ElectricCar: allOfChild("Car", { batteryCapacity: { type: "number" } }),
        Bike: allOfChild("Vehicle", { engineType: { type: "string" } }),
        CommercialCar: allOfChild("Car", { cargoCapacity: { type: "number" } }, {
          discriminator: {
            propertyName: "commercialKind",
            mapping: {
              Car: ref("Car"),
              ElectricCar: ref("ElectricCar"),
            },
          },
        }),
        Dealership: objectSchema({
          primaryCar: { $ref: ref("Car") },
          commercialVehicle: { $ref: ref("CommercialCar") },
        }),
      },
    });

    const result = transform(deepClone(doc));

    expect(result.components.schemas.CarPolymorphic).toBeDefined();
    const carRefs = result.components.schemas.CarPolymorphic.oneOf.map(branchRef);
    expect(carRefs).toContain("#/components/schemas/ElectricCar");
    expect(carRefs).toContain("#/components/schemas/CommercialCar");

    const commercialCar = result.components.schemas.CommercialCar;
    expect(commercialCar).toBeDefined();
    const commercialCarParents = commercialCar.allOf.map((item: any) => item.$ref).filter(Boolean);
    expect(commercialCarParents).toContain("#/components/schemas/Car");

    const dealershipProps = result.components.schemas.Dealership.properties;
    expect(dealershipProps.primaryCar.$ref).toBe("#/components/schemas/CarPolymorphic");
    expect(dealershipProps.commercialVehicle.$ref).toBe("#/components/schemas/CommercialCar");
    expect(result.components.schemas.CommercialCar.discriminator).toBeDefined();
  });

  it("handles nested polymorphic bases with independent wrappers", () => {
    const doc: any = createDoc({
      openapi: "3.1.0",
      paths: {
        ...jsonResponsePath("/byBase", "Animal", "Base A response"),
        ...jsonResponsePath("/byIntermediate", "Pet", "Intermediate Pet response"),
      },
      schemas: {
        Animal: discriminatorSchema("type", { Pet: "Pet", Bird: "Bird" }, {
          properties: { id: { type: "string" }, type: { type: "string" } },
        }),
        Pet: allOfChild("Animal", { owner: { type: "string" } }, {
          discriminator: {
            propertyName: "type",
            mapping: { Cat: ref("Cat"), Dog: ref("Dog") },
          },
        }),
        Bird: allOfChild("Animal", { wingSpan: { type: "number" } }),
        Cat: allOfChild("Pet", { lives: { type: "integer" } }),
        Dog: allOfChild("Pet", { barkVolume: { type: "number" } }),
      },
    });

    const result = transform(deepClone(doc));

    expect(result.components.schemas.AnimalPolymorphic).toBeDefined();
    expect(result.components.schemas.PetPolymorphic).toBeDefined();

    const animalOneOf = result.components.schemas.AnimalPolymorphic.oneOf;
    expect(animalOneOf.some((item: any) => item.$ref === "#/components/schemas/PetPolymorphic")).toBe(true);

    expect(result.paths["/byBase"].get.responses["200"].content["application/json"].schema.$ref)
      .toBe("#/components/schemas/AnimalPolymorphic");
    expect(result.paths["/byIntermediate"].get.responses["200"].content["application/json"].schema.$ref)
      .toBe("#/components/schemas/PetPolymorphic");
  });

  it("does not modify documents without discriminators", () => {
    const doc: any = createDoc({
      schemas: {
        Base: objectSchema(),
        Derived: { allOf: [{ $ref: ref("Base") }] },
      },
    });

    const before = JSON.stringify(doc);
    const result = transform(deepClone(doc));
    expect(JSON.stringify(result)).toBe(before);
  });

  it("replaces references in nested structures", () => {
    const doc: any = createDoc({
      paths: jsonResponsePath("/test", "Animal"),
      schemas: {
        Animal: testSchemas.animalWithDiscriminator({ Dog: ref("Dog"), Cat: ref("Cat") }),
        Dog: testSchemas.dogSpecialized(),
        Cat: testSchemas.catSpecialized(),
        Pack: objectSchema({
          leader: { $ref: ref("Animal") },
          members: { type: "array", items: { $ref: ref("Animal") } },
        }),
      },
    });

    const result = transform(deepClone(doc));

    expect(result.components.schemas.Pack.properties.members.items.$ref)
      .toBe("#/components/schemas/AnimalPolymorphic");
    expect(result.components.schemas.Pack.properties.leader.$ref)
      .toBe("#/components/schemas/AnimalPolymorphic");
  });

  it("creates wrapper when reference is nested inside allOf item properties", () => {
    const doc: any = createDoc({
      schemas: {
        Entity: objectSchema(),
        Animal: allOfChild("Entity", { name: { type: "string" } }, {
          discriminator: {
            propertyName: "@type",
            mapping: { Animal: ref("Animal"), Dog: ref("Dog") },
          },
        }),
        Dog: allOfChild("Animal", { value: { type: "string" } }),
        Kennel: {
          allOf: [
            { $ref: ref("Entity") },
            objectSchema({ pet: { $ref: ref("Animal") } }),
          ],
        },
      },
    });

    const result = transform(deepClone(doc));

    expect(result.components.schemas.AnimalPolymorphic).toBeDefined();
    expect(result.components.schemas.AnimalPolymorphic.oneOf.map(branchRef)).toEqual([ref("Animal"), ref("Dog")]);
    expect(result.components.schemas.Animal.discriminator).toBeUndefined();
  });

  it("handles addDiscriminatorConst option", () => {
    const doc: any = createDoc({
      schemas: {
        Animal: testSchemas.animalWithDiscriminator({ Cat: ref("Cat") }),
        Cat: testSchemas.catSpecialized(),
      },
    });

    const result = transform(deepClone(doc), { addDiscriminatorConst: false });

    const catAllOf = result.components.schemas.Cat.allOf;
    const catInline = catAllOf?.find((item: any) => item.properties && item.properties.type);
    expect(catInline).toBeUndefined();
  });

  it("adds consts for pre-existing oneOf discriminator schemas (compatibility mode on)", () => {
    const doc: any = createDoc({
      schemas: {
        EntityRef: objectSchema({ id: { type: "string" } }),
        PlaceRef: allOfChild("EntityRef"),
        PlaceRef_Ext: allOfChild("PlaceRef", { geographicSubAddress: { type: "array" } }),
        PlaceRefOrValue: {
          type: "object",
          oneOf: oneOfRefs("PlaceRef", "PlaceRef_Ext"),
          discriminator: {
            propertyName: "@type",
            mapping: {
              PlaceRef: ref("PlaceRef"),
              PlaceRef_Ext: ref("PlaceRef_Ext"),
            },
          },
        },
      },
    });

    const result = transform(deepClone(doc), {
      addDiscriminatorConst: true,
      addDiscriminatorConstToExistingOneOf: true,
    });

    const branchForPlaceRef = result.components.schemas.PlaceRefOrValue.oneOf.find((entry: any) =>
      Array.isArray(entry?.allOf) && entry.allOf.some((item: any) => item?.$ref === ref("PlaceRef"))
    );
    const branchForPlaceRefExt = result.components.schemas.PlaceRefOrValue.oneOf.find((entry: any) =>
      Array.isArray(entry?.allOf) && entry.allOf.some((item: any) => item?.$ref === ref("PlaceRef_Ext"))
    );

    const placeRefBranchConst = branchForPlaceRef?.allOf?.some(
      (item: any) => Array.isArray(item?.properties?.["@type"]?.enum) && item.properties["@type"].enum.includes("PlaceRef")
    );
    const placeRefExtBranchConst = branchForPlaceRefExt?.allOf?.some(
      (item: any) => Array.isArray(item?.properties?.["@type"]?.enum) && item.properties["@type"].enum.includes("PlaceRef_Ext")
    );

    expect(placeRefBranchConst).toBe(true);
    expect(placeRefExtBranchConst).toBe(true);
  });

  it("adds consts to both mapped schemas when compatibility mode is disabled", () => {
    const doc: any = createDoc({
      schemas: {
        EntityRef: objectSchema({ id: { type: "string" } }),
        PlaceRef: allOfChild("EntityRef"),
        PlaceRef_Ext: allOfChild("PlaceRef", { geographicSubAddress: { type: "array" } }),
        PlaceRefOrValue: {
          type: "object",
          oneOf: oneOfRefs("PlaceRef", "PlaceRef_Ext"),
          discriminator: {
            propertyName: "@type",
            mapping: {
              PlaceRef: ref("PlaceRef"),
              PlaceRef_Ext: ref("PlaceRef_Ext"),
            },
          },
        },
      },
    });

    const result = transform(deepClone(doc), {
      addDiscriminatorConst: true,
      addDiscriminatorConstToExistingOneOf: true,
      discriminatorConstPlacement: "children",
      discriminatorConstCompatibilityMode: false,
    });

    const placeRefHasConst = result.components.schemas.PlaceRef.allOf.some(
      (item: any) => Array.isArray(item?.properties?.["@type"]?.enum) && item.properties["@type"].enum.includes("PlaceRef")
    );
    const placeRefExtHasConst = result.components.schemas.PlaceRef_Ext.allOf.some(
      (item: any) => Array.isArray(item?.properties?.["@type"]?.enum) && item.properties["@type"].enum.includes("PlaceRef_Ext")
    );

    expect(placeRefHasConst).toBe(true);
    expect(placeRefExtHasConst).toBe(true);
  });

  it("replaces references in properties nested inside allOf composition items", () => {
    // Regression test for: https://github.com/Amartus/oas-utils/issues/...
    // When a schema uses allOf to compose with another, and that composition item
    // contains properties that reference a polymorphic schema, those references
    // should be replaced with the polymorphic wrapper.
    //
    // Example: Product.allOf[1].properties.productPrice.$ref → ProductPrice
    // should become: Product.allOf[1].properties.productPrice.$ref → ProductPricePolymorphic
    const doc: any = createDoc({
      schemas: {
        Base: objectSchema({ id: { type: "string" } }),
        Price: allOfChild("Base", { amount: { type: "number" } }, {
          discriminator: {
            propertyName: "@type",
            mapping: { Price: ref("Price"), PremiumPrice: ref("PremiumPrice") },
          },
        }),
        PremiumPrice: allOfChild("Price", { premiumFee: { type: "number" } }),
        Product: {
          allOf: [
            { $ref: ref("Base") },
            objectSchema({
              pricing: {
                type: "array",
                items: { $ref: ref("Price") },
              },
            }),
          ],
        },
      },
    });

    const result = transform(deepClone(doc));

    // Verify wrappers were created
    expect(result.components.schemas.PricePolymorphic).toBeDefined();
    expect(result.components.schemas.PricePolymorphic.oneOf.map(branchRef)).toEqual([ref("Price"), ref("PremiumPrice")]);
    expect(result.components.schemas.Price.discriminator).toBeUndefined();

    // Verify the nested reference was replaced
    const productPricingItems = result.components.schemas.Product.allOf[1].properties.pricing.items;
    expect(productPricingItems.$ref).toBe("#/components/schemas/PricePolymorphic");
  });

  // Regression: https://github.com/Amartus/oas-utils/issues/7
  // Every mapped child used to get a hard-coded `const`, whatever the OpenAPI version and
  // the placement, and the post-pass then constrained the oneOf branches a second time.
  // Constraints now follow the document version (enum before 3.1) and the placement, once each.
  const animalsDoc = (openapi: string) => createDoc({
    openapi,
    paths: jsonResponsePath("/animals", "Animal"),
    schemas: {
      Animal: discriminatorSchema("@type", { Cat: "Cat", Dog: "Dog" }, {
        required: ["@type"],
        properties: { "@type": { type: "string" } },
      }),
      Cat: allOfChild("Animal", { whiskers: { type: "boolean" } }),
      Dog: allOfChild("Animal", { barkVolume: { type: "integer" } }),
    },
  });

  for (const openapi of ["3.0.3", "3.1.0"]) {
    const keyword = openapi === "3.1.0" ? "const" : "enum";
    for (const discriminatorConstPlacement of ["oneOf-branches", "children"] as const) {
      for (const addDiscriminatorConstToExistingOneOf of [false, true]) {
        it(`constrains each type once with ${keyword} for OpenAPI ${openapi} (${discriminatorConstPlacement}, existing oneOf: ${addDiscriminatorConstToExistingOneOf})`, () => {
          const result = transform(animalsDoc(openapi), { discriminatorConstPlacement, addDiscriminatorConstToExistingOneOf });

          expect(result.openapi).toBe(openapi);
          expect(JSON.stringify(result)).not.toContain(keyword === "enum" ? '"const"' : '"enum"');
          expect(constraintCount(result, "@type", "Cat")).toBe(1);
          expect(constraintCount(result, "@type", "Dog")).toBe(1);
        });
      }
    }
  }

  it("leaves child schemas unchanged with oneOf-branches placement", () => {
    const doc = animalsDoc("3.0.3");
    const result = transform(deepClone(doc), { addDiscriminatorConstToExistingOneOf: true });

    expect(result.components.schemas.Cat).toEqual(doc.components.schemas.Cat);
    expect(result.components.schemas.Dog).toEqual(doc.components.schemas.Dog);
    expect(result.components.schemas.AnimalPolymorphic.oneOf.map((branch: any) => constraintsOn(branch, "@type")))
      .toEqual([[{ enum: ["Cat"] }], [{ enum: ["Dog"] }]]);
  });

  it("constrains child schemas, not branches, with children placement", () => {
    const result = transform(animalsDoc("3.0.3"), {
      addDiscriminatorConstToExistingOneOf: true,
      discriminatorConstPlacement: "children",
    });

    expect(result.components.schemas.AnimalPolymorphic.oneOf).toEqual(oneOfRefs("Cat", "Dog"));
    expect(constraintsOn(result.components.schemas.Cat, "@type")).toEqual([{ enum: ["Cat"] }]);
    expect(constraintsOn(result.components.schemas.Dog, "@type")).toEqual([{ enum: ["Dog"] }]);
  });

  it("matches running addDiscriminatorConst after the transform", () => {
    for (const openapi of ["3.0.3", "3.1.0"]) {
      const combined = transform(animalsDoc(openapi), { addDiscriminatorConstToExistingOneOf: true });
      const separate = transform(animalsDoc(openapi), { addDiscriminatorConst: false });
      addDiscriminatorConst(separate);

      expect(combined).toEqual(separate);
    }
  });

  // Animal maps itself, Pet and Bird; Pet has its own wrapper and maps itself, Cat and Dog.
  // The post-pass used to run over the created wrappers too: with oneOf-branches it added a
  // second Pet branch next to PetPolymorphic, with children it constrained Pet itself to "Pet",
  // which Cat and Dog inherit. It now only touches oneOf schemas from the input document.
  const nestedDoc = () => createDoc({
    paths: { ...jsonResponsePath("/animals", "Animal"), ...jsonResponsePath("/pets", "Pet") },
    schemas: {
      Animal: discriminatorSchema("type", { Animal: "Animal", Pet: "Pet", Bird: "Bird" }, {
        properties: { id: { type: "string" }, type: { type: "string" } },
      }),
      Pet: allOfChild("Animal", { owner: { type: "string" } }, {
        discriminator: { propertyName: "type", mapping: { Pet: ref("Pet"), Cat: ref("Cat"), Dog: ref("Dog") } },
      }),
      Bird: allOfChild("Animal", { wingSpan: { type: "number" } }),
      Cat: allOfChild("Pet", { lives: { type: "integer" } }),
      Dog: allOfChild("Pet", { bark: { type: "number" } }),
    },
  });

  for (const addDiscriminatorConstToExistingOneOf of [false, true]) {
    it(`leaves a nested wrapper's branch bare and adds no branch for it (oneOf-branches, existing oneOf: ${addDiscriminatorConstToExistingOneOf})`, () => {
      const result = transform(nestedDoc(), { addDiscriminatorConstToExistingOneOf });
      const animalBranches = result.components.schemas.AnimalPolymorphic.oneOf;

      expect(animalBranches.map(branchRef)).toEqual([ref("Animal"), ref("PetPolymorphic"), ref("Bird")]);
      expect(animalBranches.map((branch: any) => constraintsOn(branch, "type")))
        .toEqual([[{ enum: ["Animal"] }], [], [{ enum: ["Bird"] }]]);
      for (const value of ["Animal", "Pet", "Bird", "Cat", "Dog"]) {
        expect(constraintCount(result, "type", value)).toBe(1);
      }
    });

    it(`does not constrain a parent that has its own wrapper (children, existing oneOf: ${addDiscriminatorConstToExistingOneOf})`, () => {
      const result = transform(nestedDoc(), { addDiscriminatorConstToExistingOneOf, discriminatorConstPlacement: "children" });

      expect(constraintsOn(result.components.schemas.Pet, "type")).toEqual([]);
      expect(constraintsOn(result.components.schemas.Cat, "type")).toEqual([{ enum: ["Cat"] }]);
      expect(constraintsOn(result.components.schemas.Dog, "type")).toEqual([{ enum: ["Dog"] }]);
      for (const value of ["Animal", "Pet", "Bird", "Cat", "Dog"]) {
        expect(constraintCount(result, "type", value)).toBe(1);
      }
    });
  }

  const placements = ["oneOf-branches", "children"] as const;

  // A union whose branch is itself a union discriminating on the same property owns the
  // values that nested union maps. The shared addDiscriminatorConst strategies used to
  // ignore that, so running the two steps separately broke the nested hierarchy.
  it("admits each mapped value through exactly one branch when the steps run separately (oneOf-branches)", () => {
    const result = transform(nestedDoc(), { addDiscriminatorConst: false });
    addDiscriminatorConst(result, { placement: "oneOf-branches" });

    for (const value of ["Animal", "Pet", "Bird"]) {
      expect(branchesAdmitting(result, "AnimalPolymorphic", "type", value), `AnimalPolymorphic: ${value}`).toBe(1);
    }
    for (const value of ["Pet", "Cat", "Dog"]) {
      expect(branchesAdmitting(result, "PetPolymorphic", "type", value), `PetPolymorphic: ${value}`).toBe(1);
    }
  });

  /** Every mapping value of every oneOf + discriminator schema is admitted by exactly one branch. */
  const expectEachMappedValueAdmittedOnce = (doc: any): void => {
    for (const [name, schema] of Object.entries<any>(doc.components.schemas)) {
      if (!Array.isArray(schema?.oneOf) || !schema.discriminator?.mapping) continue;
      for (const value of Object.keys(schema.discriminator.mapping)) {
        expect(branchesAdmitting(doc, name, schema.discriminator.propertyName, value), `${name}: ${value}`).toBe(1);
      }
    }
  };

  // Pet is not in its own mapping: PetPolymorphic does not admit "Pet", so AnimalPolymorphic
  // needs a constrained Pet branch next to PetPolymorphic.
  const abstractPetDoc = (openapi = "3.0.0") => {
    const doc = nestedDoc();
    doc.openapi = openapi;
    doc.components.schemas.Pet.discriminator.mapping = { Cat: ref("Cat"), Dog: ref("Dog") };
    return doc;
  };

  // Animal also maps Cat's subtypes (TMF style). CatPolymorphic admits them, so
  // AnimalPolymorphic must not list them again as branches of its own.
  const grandchildrenDoc = (openapi = "3.0.0") => createDoc({
    openapi,
    paths: { ...jsonResponsePath("/animals", "Animal"), ...jsonResponsePath("/cats", "Cat") },
    schemas: {
      Animal: discriminatorSchema("type", { Animal: "Animal", Cat: "Cat", Panthera: "Panthera", Lion: "Lion" }, {
        properties: { type: { type: "string" } },
      }),
      Cat: allOfChild("Animal", { lives: { type: "integer" } }, {
        discriminator: { propertyName: "type", mapping: { Cat: ref("Cat"), Panthera: ref("Panthera"), Lion: ref("Lion") } },
      }),
      Panthera: allOfChild("Cat", { spots: { type: "string" } }),
      Lion: allOfChild("Cat", { mane: { type: "string" } }),
    },
  });

  for (const openapi of ["3.0.3", "3.1.0"]) {
    const keyword = openapi === "3.1.0" ? "const" : "enum";
    for (const placement of placements) {
      it(`does not list subtypes a nested wrapper admits as branches of their own (${openapi}, ${placement})`, () => {
        const result = transform(grandchildrenDoc(openapi), { discriminatorConstPlacement: placement });

        expect(result.components.schemas.AnimalPolymorphic.oneOf.map(branchRef))
          .toEqual([ref(placement === "children" ? "AnimalOneOf" : "Animal"), ref("CatPolymorphic")]);
        expect(JSON.stringify(result)).not.toContain(keyword === "enum" ? '"const"' : '"enum"');
        expectEachMappedValueAdmittedOnce(result);
      });

      it(`admits an intermediate base missing from its own mapping (${openapi}, ${placement})`, () => {
        const result = transform(abstractPetDoc(openapi), { discriminatorConstPlacement: placement });

        expect(result.components.schemas.AnimalPolymorphic.oneOf.map(branchRef))
          .toEqual([ref(placement === "children" ? "AnimalOneOf" : "Animal"), ref("PetPolymorphic"), ref("Bird"), ref("Pet")]);
        expect(JSON.stringify(result)).not.toContain(keyword === "enum" ? '"const"' : '"enum"');
        expectEachMappedValueAdmittedOnce(result);
      });
    }
  }

  // Three levels: Animal maps Mammal, Cat and Lion; Mammal maps Cat and Lion (or only Cat);
  // Cat maps Lion. MammalPolymorphic admits Cat and Lion, so AnimalPolymorphic must list
  // neither CatPolymorphic nor Lion next to it.
  const threeLevelDoc = (openapi: string, mammalMapsLion: boolean) => createDoc({
    openapi,
    paths: { ...jsonResponsePath("/animals", "Animal"), ...jsonResponsePath("/mammals", "Mammal"), ...jsonResponsePath("/cats", "Cat") },
    schemas: {
      Animal: discriminatorSchema("type", { Animal: "Animal", Mammal: "Mammal", Cat: "Cat", Lion: "Lion" }, {
        properties: { type: { type: "string" } },
      }),
      Mammal: allOfChild("Animal", { fur: { type: "string" } }, {
        discriminator: {
          propertyName: "type",
          mapping: { Mammal: ref("Mammal"), Cat: ref("Cat"), ...(mammalMapsLion && { Lion: ref("Lion") }) },
        },
      }),
      Cat: allOfChild("Mammal", { lives: { type: "integer" } }, {
        discriminator: { propertyName: "type", mapping: { Cat: ref("Cat"), Lion: ref("Lion") } },
      }),
      Lion: allOfChild("Cat", { mane: { type: "string" } }),
    },
  });

  for (const openapi of ["3.0.3", "3.1.0"]) {
    for (const mammalMapsLion of [true, false]) {
      const shape = `${openapi}, Mammal maps Lion: ${mammalMapsLion}`;

      for (const aliasOnly of [false, true]) {
        it(`keeps an alias without duplicating its nested wrapper (${shape}, alias only: ${aliasOnly})`, () => {
          const doc = threeLevelDoc(openapi, mammalMapsLion);
          const mapping = doc.components.schemas.Animal.discriminator.mapping;
          mapping.kitty = ref("Cat");
          if (aliasOnly) delete mapping.Cat;

          const result = transform(doc);
          expectEachMappedValueAdmittedOnce(result);
          expect(result.components.schemas.AnimalPolymorphic.oneOf.map(branchRef)).toEqual([
            ref("Animal"), ref("MammalPolymorphic"), ref("Cat"),
          ]);
        });
      }

      for (const mergeNestedOneOf of [false, true]) {
        it(`does not list a nested wrapper another nested wrapper admits (${shape}, merge nested oneOf: ${mergeNestedOneOf})`, () => {
          const combined = transform(threeLevelDoc(openapi, mammalMapsLion), { addDiscriminatorConstToExistingOneOf: true, mergeNestedOneOf });
          expectEachMappedValueAdmittedOnce(combined);
          if (!mergeNestedOneOf) {
            expect(combined.components.schemas.AnimalPolymorphic.oneOf.map(branchRef)).toEqual([ref("Animal"), ref("MammalPolymorphic")]);
          }

          const separate = transform(threeLevelDoc(openapi, mammalMapsLion), { addDiscriminatorConst: false, mergeNestedOneOf });
          addDiscriminatorConst(separate);
          expectEachMappedValueAdmittedOnce(separate);
          expect(combined).toEqual(separate);
        });
      }

      it(`does not list a nested wrapper another nested wrapper admits (${shape}, children)`, () => {
        const result = transform(threeLevelDoc(openapi, mammalMapsLion), { discriminatorConstPlacement: "children" });

        expect(result.components.schemas.AnimalPolymorphic.oneOf.map(branchRef)).toEqual([ref("AnimalOneOf"), ref("MammalPolymorphic")]);
        expectEachMappedValueAdmittedOnce(result);
      });
    }
  }

  // Animal maps Panthera under two values; CatPolymorphic admits only "Panthera", so the
  // Panthera branch Animal keeps must admit only "panthera".
  for (const openapi of ["3.0.3", "3.1.0"]) {
    it(`constrains a branch partly covered by a nested wrapper to the other values (${openapi})`, () => {
      const doc = () => createDoc({
        openapi,
        paths: { ...jsonResponsePath("/animals", "Animal"), ...jsonResponsePath("/cats", "Cat") },
        schemas: {
          Animal: discriminatorSchema("type", { Cat: "Cat", Panthera: "Panthera", panthera: "Panthera" }, {
            properties: { type: { type: "string" } },
          }),
          Cat: allOfChild("Animal", { lives: { type: "integer" } }, {
            discriminator: { propertyName: "type", mapping: { Cat: ref("Cat"), Panthera: ref("Panthera") } },
          }),
          Panthera: allOfChild("Cat", { spots: { type: "string" } }),
        },
      });

      const combined = transform(doc(), { addDiscriminatorConstToExistingOneOf: true });
      expectEachMappedValueAdmittedOnce(combined);

      const separate = transform(doc(), { addDiscriminatorConst: false });
      addDiscriminatorConst(separate);
      expect(combined).toEqual(separate);
    });
  }

  it("admits each mapped value once in the extensible fixture with default options", async () => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const input = await loadYaml(path.resolve(__dirname, "resources", "extensible-allof-nested-discriminators.input.yaml"));

    const result = transform(input, { addDiscriminatorConstToExistingOneOf: true });

    expect(result.components.schemas.AnimalPolymorphic.oneOf.map(branchRef)).toEqual([ref("Animal"), ref("CatPolymorphic")]);
    expectEachMappedValueAdmittedOnce(result);
  });

  // Animal also maps Kitty to Pet. PetPolymorphic admits "Pet" but not "Kitty", so the Pet
  // branch next to it is constrained to "Kitty" only, and a second run must leave it so.
  for (const mergeNestedOneOf of [false, true]) {
    it(`admits a wrapped base's extra value once, and add-discriminator-const keeps it so (merge nested oneOf: ${mergeNestedOneOf})`, () => {
      const doc = nestedDoc();
      doc.components.schemas.Animal.discriminator.mapping.Kitty = ref("Pet");

      const result = transform(doc, { addDiscriminatorConstToExistingOneOf: true, mergeNestedOneOf });
      expectEachMappedValueAdmittedOnce(result);

      const before = deepClone(result);
      addDiscriminatorConst(result);
      expect(result).toEqual(before);
    });
  }

  for (const [name, doc] of [["nested", nestedDoc], ["abstract intermediate base", abstractPetDoc], ["grandchildren mapped", grandchildrenDoc]] as const) {
    it(`matches running addDiscriminatorConst after the transform for nested hierarchies (${name})`, () => {
      const combined = transform(doc(), { addDiscriminatorConstToExistingOneOf: true });
      const separate = transform(doc(), { addDiscriminatorConst: false });
      addDiscriminatorConst(separate);

      expect(combined).toEqual(separate);
    });
  }

  // A oneOf from the input document that references a base which gets its own wrapper
  // is redirected to that wrapper: its branch must keep admitting the base's subtypes,
  // and the wrapper itself must not be constrained to the base's value.
  const containerDoc = () => createDoc({
    paths: { ...jsonResponsePath("/containers", "Container"), ...jsonResponsePath("/pets", "Pet") },
    schemas: {
      Container: {
        oneOf: [{ $ref: ref("Pet") }, { $ref: ref("Fish") }],
        discriminator: { propertyName: "type", mapping: { Pet: ref("Pet"), Fish: ref("Fish") } },
      },
      Pet: discriminatorSchema("type", { Pet: "Pet", Cat: "Cat", Dog: "Dog" }, {
        required: ["type"],
        properties: { type: { type: "string" } },
      }),
      Fish: objectSchema({ type: { type: "string" } }),
      Cat: allOfChild("Pet", { lives: { type: "integer" } }),
      Dog: allOfChild("Pet", { bark: { type: "number" } }),
    },
  });

  for (const placement of placements) {
    it(`keeps admitting a wrapped base's subtypes through an existing oneOf (${placement})`, () => {
      const result = transform(containerDoc(), { addDiscriminatorConstToExistingOneOf: true, discriminatorConstPlacement: placement });

      expect(result.components.schemas.PetPolymorphic.allOf).toBeUndefined();
      for (const value of ["Pet", "Cat", "Dog", "Fish"]) {
        expect(branchesAdmitting(result, "Container", "type", value), `Container: ${value}`).toBe(1);
      }
      for (const value of ["Pet", "Cat", "Dog"]) {
        expect(branchesAdmitting(result, "PetPolymorphic", "type", value), `PetPolymorphic: ${value}`).toBe(1);
      }
    });
  }

  // Two discriminator values mapped to the same schema used to give that schema two
  // identical branches (so neither value validated), and children placement constrained
  // it to only one of its values.
  for (const placement of placements) {
    it(`gives a schema mapped by several values one branch admitting all of them (${placement})`, () => {
      const result = transform(createDoc({
        paths: jsonResponsePath("/animals", "Animal"),
        schemas: {
          Animal: discriminatorSchema("type", { Cat: "Cat", Feline: "Cat", Dog: "Dog" }, {
            properties: { type: { type: "string" } },
          }),
          Cat: allOfChild("Animal", { whiskers: { type: "boolean" } }),
          Dog: allOfChild("Animal", { bark: { type: "number" } }),
        },
      }), { discriminatorConstPlacement: placement });

      expect(result.components.schemas.AnimalPolymorphic.oneOf.map(branchRef)).toEqual([ref("Cat"), ref("Dog")]);
      for (const value of ["Cat", "Feline", "Dog"]) {
        expect(branchesAdmitting(result, "AnimalPolymorphic", "type", value), `AnimalPolymorphic: ${value}`).toBe(1);
      }
    });
  }
});
