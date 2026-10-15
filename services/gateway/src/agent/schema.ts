/**
 * Schema cleanup for providers whose function-calling schema is stricter than
 * JSON Schema.
 *
 * Kept in its own module with no imports, for two reasons. It is a pure
 * function, so it belongs apart from the provider loops that use it. And it is
 * directly unit-testable that way: anything importing the logger pulls in a
 * runtime dependency that Node's type-stripping cannot resolve from a test.
 *
 * Only the OpenAI-compatible path needs this. The Anthropic Messages API takes
 * ordinary JSON Schema, so Claude tools pass through untouched.
 */

/**
 * Keywords removed outright.
 *
 * Gemini rejects `anyOf`, `exclusiveMinimum` and `exclusiveMaximum` with an
 * opaque "Unknown name" 400 that names none of them, and `$schema` describes
 * the schema rather than the input. The rest are composition keywords that
 * add nothing a model can act on but do make some providers reject the whole
 * request.
 *
 * This is deliberately conservative: it removes what is known to break rather
 * than attempting a translation. A tool with an unrepresentable constraint
 * still works, it is just described slightly less precisely to the model, and
 * the gateway re-validates arguments upstream regardless.
 */
const DROP = new Set([
  '$schema',
  '$id',
  '$ref',
  '$defs',
  'definitions',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'additionalProperties',
  'patternProperties',
  'const',
  'examples',
  'default',
  'oneOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
]);

/**
 * Keys that must never be ASSIGNED, whatever a schema chooses to call them.
 *
 * An upstream's inputSchema is untrusted JSON, and JSON.parse makes `__proto__`
 * an OWN property, so Object.entries below hands it over like any other key.
 * Assigning it -- `out[key] = value` -- does not create a property: it reaches
 * the accessor on Object.prototype and REPLACES the prototype of `out`.
 *
 * Object.prototype itself is never touched, so this is not the global form of
 * prototype pollution, and the serialised output is unaffected because
 * JSON.stringify ignores inherited properties. Verified both ways before
 * writing this.
 *
 * The damage is narrower and real. The last lines of this function infer a
 * missing `type` by testing `out.type === undefined`, and that read traverses
 * the replaced prototype. So an upstream that ships
 * `{"__proto__": {"type": "number"}}` makes the test see a type that is not an
 * own property, the inference is skipped, stringify omits it, and the model
 * receives a schema with no type at all -- which, as the comment down there
 * says, some providers reject. One hostile tool definition, and the chat agent
 * stops working for that tool.
 *
 * None of these three is a JSON Schema keyword, so skipping them loses nothing.
 */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Depth cap, so a pathological or self-referential-looking schema terminates. */
const MAX_DEPTH = 8;

export function sanitiseSchemaForLlm(schema: unknown, depth = 0): Record<string, unknown> {
  if (depth > MAX_DEPTH || schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    // Degrade rather than throw: one malformed upstream schema must not take
    // down the whole chat request.
    return { type: 'object' };
  }

  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(src)) {
    if (DROP.has(key) || UNSAFE_KEYS.has(key)) continue;

    if (key === 'anyOf' && Array.isArray(value)) {
      // Collapse to the first object-ish branch. anyOf usually exists only to
      // express nullability, so collapsing loses little, whereas dropping the
      // property would lose the field entirely.
      const first = value.find((b) => b && typeof b === 'object');
      if (first) Object.assign(out, sanitiseSchemaForLlm(first, depth + 1));
      continue;
    }

    if (key === 'properties' && value && typeof value === 'object') {
      const props: Record<string, unknown> = {};
      for (const [name, sub] of Object.entries(value as Record<string, unknown>)) {
        // A PROPERTY NAME is attacker-chosen too, and props is assigned into
        // exactly like out is.
        if (UNSAFE_KEYS.has(name)) continue;
        props[name] = sanitiseSchemaForLlm(sub, depth + 1);
      }
      out.properties = props;
      continue;
    }

    if (key === 'items') {
      out.items = sanitiseSchemaForLlm(value, depth + 1);
      continue;
    }

    out[key] = value;
  }

  // A schema with no type is rejected by some providers, so infer one.
  if (out.type === undefined) out.type = out.properties !== undefined ? 'object' : 'string';
  return out;
}
