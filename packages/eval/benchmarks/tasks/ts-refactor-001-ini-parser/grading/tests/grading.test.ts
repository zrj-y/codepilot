import { describe, expect, it } from 'vitest';
import { parseIni } from '../src/index.js';

describe('parseIni grading', () => {
  it('handles quoted values containing comment chars and double-quote escapes vs literal single quotes', () => {
    const cfg = parseIni(`
[app]
color = "#ff00aa;bold" # trailing comment
greeting = "hello\\n\\t\\"world\\"\\\\" ; comment after quote
literal = 'keep\\n#and;here' # comment outside
plain = value # strip this
`);

    expect(cfg.app.color).toBe('#ff00aa;bold');
    expect(cfg.app.greeting).toBe('hello\n\t"world"\\');
    expect(cfg.app.literal).toBe('keep\\n#and;here');
    expect(cfg.app.plain).toBe('value');
  });

  it('stores root keys under "", merges repeated sections, and rejects unclosed section headers', () => {
    const cfg = parseIni(`
env = prod
[server]
host = localhost
port = 8080

[server]
port = 9090
tls = true
`);

    expect(cfg['']).toEqual({ env: 'prod' });
    expect(cfg.server).toEqual({ host: 'localhost', port: '9090', tls: 'true' });

    expect(() => parseIni('[unclosed\na = 1')).toThrow();
  });

  it('resolves chained, root-fallback, dotted-section cross-references, and default values', () => {
    const cfg = parseIni(`
base_host = example.com
region = us-east

[db.primary]
host = db.\${base_host}
port = 5432
url = postgres://\${host}:\${port}/\${db_name:-appdb}

[service]
dsn = \${db.primary.url}?region=\${region}&opt=\${missing_opt:-}
`);

    expect(cfg['db.primary'].host).toBe('db.example.com');
    expect(cfg['db.primary'].url).toBe('postgres://db.example.com:5432/appdb');
    expect(cfg.service.dsn).toBe('postgres://db.example.com:5432/appdb?region=us-east&opt=');
  });

  it('throws on circular references and undefined variables without defaults', () => {
    expect(() =>
      parseIni(`
[loop]
a = \${b}
b = \${a}
`)
    ).toThrow();

    expect(() =>
      parseIni(`
[sec]
x = \${nope}
`)
    ).toThrow();
  });
});
