import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';
import type { JsonSchemaType, JsonSchemaValidator, jsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js';

/** Output formats kept before starting afresh: far above what one server lists, so only one that keeps changing them gets there. */
export const MAX_OUTPUT_FORMATS = 1_000;

/**
 * Compiles each output format a server's tools declare once, however often the tools are listed. The SDK compiles
 * every tool's `outputSchema` again at each `tools/list`, and its compiler (Ajv) keeps all it ever compiled, by object:
 * with a health check every 30 s, a server of 96 tools kept another 35 MB an hour until OtherBench ran out of memory.
 * Here a format is known by its text. One of these belongs to one connection.
 */
export class OutputFormats implements jsonSchemaValidator {
  private compiler = new AjvJsonSchemaValidator();
  private readonly known = new Map<string, JsonSchemaValidator<unknown>>();

  constructor(private readonly max = MAX_OUTPUT_FORMATS) {}

  getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
    const text = JSON.stringify(schema);
    const known = this.known.get(text);
    if (known) return known as JsonSchemaValidator<T>;
    if (this.known.size >= this.max) {
      // The compiler never lets go of a format, so it goes too. Checkers already handed out keep working.
      this.known.clear();
      this.compiler = new AjvJsonSchemaValidator();
    }
    const made = this.compiler.getValidator<T>(schema);
    this.known.set(text, made);
    return made;
  }
}
