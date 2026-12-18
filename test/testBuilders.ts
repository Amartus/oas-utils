export function ref(name: string): string {
  return `#/components/schemas/${name}`;
}

export function objectSchema(properties: Record<string, unknown> = {}): any {
  return { type: "object", properties };
}

export function oneOfRefs(...schemaNames: string[]): Array<{ $ref: string }> {
  return schemaNames.map((name) => ({ $ref: ref(name) }));
}

export function discriminatorOneOf(propertyName: string, mapping: Record<string, string>): any {
  return {
    oneOf: oneOfRefs(...Object.values(mapping)),
    discriminator: {
      propertyName,
      mapping: Object.fromEntries(
        Object.entries(mapping).map(([discriminatorValue, schemaName]) => [discriminatorValue, ref(schemaName)])
      ),
    },
  };
}

export function createDoc(opts: {
  openapi?: string;
  info?: Record<string, unknown>;
  paths?: Record<string, unknown>;
  schemas?: Record<string, unknown>;
} = {}): any {
  const {
    openapi = "3.0.0",
    info,
    paths,
    schemas = {},
  } = opts;

  const doc: any = {
    openapi,
    components: { schemas },
  };

  if (info) doc.info = info;
  if (paths) doc.paths = paths;

  return doc;
}

export function constraintFragment(propName: string, value: string | string[], kind: "const" | "enum"): any {
  const values = Array.isArray(value) ? value : [value];
  return {
    type: "object",
    properties: {
      [propName]: kind === "const" ? { const: values[0] } : { enum: values },
    },
  };
}

export function hasConstraint(schema: any, propName: string, value: string | string[], kind: "const" | "enum"): boolean {
  const values = Array.isArray(value) ? value : [value];
  if (!Array.isArray(schema?.allOf)) return false;
  return schema.allOf.some((item: any) =>
    kind === "const"
      ? values.length === 1 && item?.properties?.[propName]?.const === values[0]
      : Array.isArray(item?.properties?.[propName]?.enum) && values.every((entry) => item.properties[propName].enum.includes(entry))
  );
}

export class TestDocBuilder {
  private doc: any = createDoc();

  withOpenApi(version: string): this {
    this.doc.openapi = version;
    return this;
  }

  withInfo(title = "Test API", version = "1.0.0"): this {
    this.doc.info = { title, version };
    return this;
  }

  withSchema(name: string, schema: any = objectSchema()): this {
    this.doc.components.schemas[name] = schema;
    return this;
  }

  withParent(name: string, propertyName: string, mapping: Record<string, string>): this {
    this.doc.components.schemas[name] = discriminatorOneOf(propertyName, mapping);
    return this;
  }

  build(): any {
    return JSON.parse(JSON.stringify(this.doc));
  }
}

/**
 * Whether a schema admits an instance whose discriminator property holds `value`, looking only
 * at const/enum constraints on that property: allOf items must all admit, a oneOf must have
 * exactly one admitting branch, refs are resolved against the component schemas.
 */
export function admitsDiscriminatorValue(doc: any, node: any, propName: string, value: string, seen: Set<string> = new Set()): boolean {
  if (!node || typeof node !== "object") return true;
  if (typeof node.$ref === "string") {
    const name = node.$ref.replace("#/components/schemas/", "");
    if (seen.has(name)) return true;
    return admitsDiscriminatorValue(doc, doc.components.schemas[name], propName, value, new Set(seen).add(name));
  }
  const prop = node.properties?.[propName];
  if (prop && "const" in prop && prop.const !== value) return false;
  if (prop && Array.isArray(prop.enum) && !prop.enum.includes(value)) return false;
  if (Array.isArray(node.allOf) && !node.allOf.every((item: any) => admitsDiscriminatorValue(doc, item, propName, value, seen))) {
    return false;
  }
  if (Array.isArray(node.oneOf)) {
    return node.oneOf.filter((item: any) => admitsDiscriminatorValue(doc, item, propName, value, seen)).length === 1;
  }
  return true;
}

/** How many oneOf branches of a component schema admit a discriminator value (1 means oneOf validates). */
export function branchesAdmitting(doc: any, schemaName: string, propName: string, value: string): number {
  const branches = doc.components.schemas[schemaName]?.oneOf ?? [];
  return branches.filter((branch: any) => admitsDiscriminatorValue(doc, branch, propName, value, new Set([schemaName]))).length;
}
