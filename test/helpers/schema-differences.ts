/** The parts of an OpenAPI schema that our document uses. */
export interface Schema {
  /** `#/components/schemas/<name>`. */
  $ref?: string;
  type?: string;
  nullable?: boolean;
  enum?: unknown[];
  oneOf?: Schema[];
  allOf?: Schema[];
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  /** An object whose fields are not listed, such as an event's payload. */
  additionalProperties?: boolean;
}

/**
 * Every way `value` differs from what `schema` says, each naming the place, such
 * as `data[0].url: not documented`. It knows only the features listed above, and
 * reports anything it can't check, so a vague schema doesn't pass.
 */
export function differences(
  schema: Schema,
  value: unknown,
  schemas: Record<string, Schema>,
  at: string,
): string[] {
  const check = (part: Schema, item: unknown, where: string) =>
    differences(part, item, schemas, where);

  if (schema.$ref) {
    return check(schemas[schema.$ref.split('/').pop()!], value, at);
  }
  if (value === null) return schema.nullable ? [] : [`${at}: null`];
  // How Swagger writes a `$ref` that has a description of its own.
  if (schema.allOf) return schema.allOf.flatMap((s) => check(s, value, at));
  if (schema.oneOf) {
    const fits = schema.oneOf.some((s) => check(s, value, at).length === 0);
    return fits ? [] : [`${at}: fits none of the oneOf schemas`];
  }
  const type = Array.isArray(value) ? 'array' : typeof value;
  if (type !== schema.type) return [`${at}: ${type}, not ${schema.type}`];
  if (schema.enum && !schema.enum.includes(value)) {
    return [`${at}: not one of ${schema.enum.join(', ')}`];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, i) =>
      check(schema.items!, item, `${at}[${i}]`),
    );
  }
  if (type !== 'object') return [];

  const { properties, required = [], additionalProperties } = schema;
  if (!properties) {
    return additionalProperties ? [] : [`${at}: no fields documented`];
  }
  const object = value as Record<string, unknown>;
  return [
    ...required
      .filter((key) => !Object.hasOwn(object, key))
      .map((key) => `${at}.${key}: missing`),
    ...Object.entries(object).flatMap(([key, item]) =>
      Object.hasOwn(properties, key)
        ? check(properties[key], item, `${at}.${key}`)
        : [`${at}.${key}: not documented`],
    ),
  ];
}
