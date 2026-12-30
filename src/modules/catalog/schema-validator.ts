import { Ajv, type ValidateFunction } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule, { type FormatsPlugin } from 'ajv-formats';

export type SchemaIssue = { path: string; message: string };
// ajv-formats e CommonJS; sob nodenext o default chega aninhado nos tipos, mas nao em runtime.
const addFormats = addFormatsModule as unknown as FormatsPlugin;

/** Compila cada contrato uma vez. O cache por id nunca fica velho porque a versao publicada e imutavel. */
export class SchemaValidator {
  private readonly cache = new Map<string, ValidateFunction>();

  private compile(schema: object): ValidateFunction {
    const dialect = (schema as { $schema?: unknown }).$schema;
    const draft2020 = typeof dialect === 'string' && dialect.includes('2020-12');
    const options = { allErrors: false, strict: false, allowUnionTypes: true, validateFormats: true } as const;
    const ajv = draft2020 ? new Ajv2020(options) : new Ajv(options);
    addFormats(ajv);
    return ajv.compile(schema);
  }

  /** Motivo da recusa, ou null se o schema compila. */
  schemaProblem(schema: object): string | null {
    try {
      this.compile(schema);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  validate(id: string, schema: object, data: unknown): SchemaIssue[] {
    let validator = this.cache.get(id);
    if (!validator) this.cache.set(id, (validator = this.compile(schema)));
    if (validator(data)) return [];
    // Sem `params` nem `data` do ajv: poderiam devolver valores sensiveis do payload.
    return (validator.errors ?? []).map((e) => ({ path: e.instancePath || '/', message: e.message ?? e.keyword }));
  }
}
