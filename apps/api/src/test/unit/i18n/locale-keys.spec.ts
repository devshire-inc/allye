import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { ACCESS_MANAGER_PROTECTED } from '../../../access/permissions/access-groups/infrastructure/access-manager-protection.js';
import { LAST_PERMISSION_HOLDER } from '../../../access/permissions/access-groups/infrastructure/last-permission-holder.js';
import { SupportedLanguage } from '../../../common/enums/supported-language.enum.js';

const SRC = join(__dirname, '..', '..', '..');

/** Keys that reach a translation through a constant another file exports. */
const IMPORTED: Record<string, string> = { ACCESS_MANAGER_PROTECTED, LAST_PERMISSION_HOLDER };

const texts = (node: unknown, prefix = ''): string[] =>
  Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    typeof value === 'string' ? [prefix + key] : texts(value, `${prefix}${key}.`),
  );

const keysByLanguage = Object.values(SupportedLanguage).map(
  (language) =>
    [language, texts(JSON.parse(readFileSync(join(SRC, 'i18n', 'locales', `${language}.json`), 'utf8'))).sort()] as const,
);

const sources = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return path === join(SRC, 'test') ? [] : sources(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });

/** Every key given to `translate` or `t`. `unread`: calls whose key this test cannot tell. `extra`: calls with more than `lang`. */
function askedKeys() {
  const keys = new Set<string>();
  const unread: string[] = [];
  const extra: string[] = [];
  for (const file of sources(SRC)) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const constants = new Map<string, ts.Expression[]>();
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        constants.set(node.name.text, [...(constants.get(node.name.text) ?? []), node.initializer]);
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText();
        if (name === 'translate' || name === 't') calls.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    const read = (node: ts.Expression | undefined, seen: string[] = []): string[] | null => {
      if (!node) return null;
      if (ts.isStringLiteralLike(node)) return [node.text];
      if (ts.isConditionalExpression(node)) {
        const branches = [read(node.whenTrue, seen), read(node.whenFalse, seen)];
        return branches.includes(null) ? null : (branches as string[][]).flat();
      }
      if (!ts.isIdentifier(node) || seen.includes(node.text)) return null;
      if (IMPORTED[node.text]) return [IMPORTED[node.text]];
      const values = (constants.get(node.text) ?? []).map((value) => read(value, [...seen, node.text]));
      return values.length === 0 || values.includes(null) ? null : (values as string[][]).flat();
    };

    for (const call of calls) {
      const found = read(call.arguments[0]);
      if (found) found.forEach((key) => keys.add(key));
      else unread.push(`${relative(SRC, file)}: ${call.getText()}`);

      const options = call.arguments[1];
      const onlyLang =
        !options ||
        (ts.isObjectLiteralExpression(options) && options.properties.every((property) => property.name?.getText() === 'lang'));
      if (!onlyLang) extra.push(`${relative(SRC, file)}: ${call.getText()}`);
    }
  }
  return { keys: [...keys].sort(), unread, extra };
}

describe('translation files (ALY-306 AC-05)', () => {
  it.each(keysByLanguage)('%s has the same keys as en-US', (_language, keys) => {
    expect(keys).toEqual(keysByLanguage.find(([language]) => language === SupportedLanguage.EN_US)![1]);
  });

  const asked = askedKeys();

  it('can tell the key of every translation call', () => {
    expect(asked.unread).toEqual([]);
    expect(asked.keys.length).toBeGreaterThan(30);
  });

  // D-06: the library rescans a finished text for "$t(", so request text in `args` can stall the process
  it('gives a translation nothing but the language', () => {
    expect(asked.extra).toEqual([]);
  });

  it.each(keysByLanguage)('%s has every key the code asks for', (_language, keys) => {
    const present = new Set(keys);
    expect(asked.keys.filter((key) => !present.has(key))).toEqual([]);
  });
});
