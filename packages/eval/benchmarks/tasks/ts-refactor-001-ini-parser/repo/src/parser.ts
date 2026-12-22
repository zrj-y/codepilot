import { parseValue, stripComment } from './lexer.js';
import type { IniDocument } from './types.js';

export function parseRawIni(input: string): IniDocument {
  const doc: IniDocument = {};
  let currentSection: string | null = null;

  for (const rawLine of input.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }

    if (trimmed.startsWith('[')) {
      const header = stripComment(trimmed);
      if (header.endsWith(']')) {
        const name = header.slice(1, -1).trim();
        currentSection = name;
        doc[currentSection] = {};
      }
      continue;
    }

    const eqIdx = rawLine.indexOf('=');
    if (eqIdx === -1) {
      throw new Error(`Invalid INI line (missing "="): ${rawLine}`);
    }
    if (currentSection === null) {
      continue;
    }

    const key = rawLine.slice(0, eqIdx).trim();
    const val = parseValue(rawLine.slice(eqIdx + 1));
    doc[currentSection][key] = val;
  }

  return doc;
}
