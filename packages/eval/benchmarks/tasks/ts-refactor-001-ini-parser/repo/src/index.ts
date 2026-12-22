import { parseRawIni } from './parser.js';
import { resolveInterpolations } from './resolver.js';
import type { IniDocument } from './types.js';

export function parseIni(input: string): IniDocument {
  const raw = parseRawIni(input);
  return resolveInterpolations(raw);
}

export type { IniDocument } from './types.js';
