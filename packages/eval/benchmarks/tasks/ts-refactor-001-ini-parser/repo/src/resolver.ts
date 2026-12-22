import type { IniDocument } from './types.js';

export function resolveInterpolations(doc: IniDocument): IniDocument {
  const out: IniDocument = {};

  for (const [section, entries] of Object.entries(doc)) {
    out[section] = {};
    for (const [key, value] of Object.entries(entries)) {
      out[section][key] = value.replace(/\$\{([^}]+)\}/g, (_match, ref: string) => {
        const resolved = entries[ref.trim()];
        if (resolved === undefined) {
          throw new Error(`Undefined variable: ${ref}`);
        }
        return resolved;
      });
    }
  }

  return out;
}
