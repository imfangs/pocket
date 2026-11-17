import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';

const vite = await createServer({ configFile: false, root: fileURLToPath(new URL('..', import.meta.url)),
  esbuild: { jsx: 'automatic' }, optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, hmr: false }, appType: 'custom' });
after(() => vite.close());
const { syntaxLanguage, highlightSyntax, createSyntaxHighlighter, SYNTAX_SOURCE_LIMIT } = await vite.ssrLoadModule('/src/syntaxHighlight.ts');
const { syntaxTokenNodes } = await vite.ssrLoadModule('/src/MarkdownCode.tsx');
const { default: MessageMarkdown } = await vite.ssrLoadModule('/src/MessageMarkdown.tsx');
const flatten = tree => tree.map(token => typeof token === 'string' ? token : flatten(token.content)).join('');

test('language aliases are finite, normalized and never resolve unknown names through object prototypes', () => {
  for (const [input, expected] of [['TS', 'typescript'], ['js', 'javascript'], ['sh', 'bash'], ['zsh', 'bash'], ['py', 'python'], ['html', 'markup'], ['yml', 'yaml']])
    assert.equal(syntaxLanguage(input), expected);
  for (const language of [undefined, '', 'plaintext', 'not-a-language', 'constructor', '__proto__']) assert.equal(syntaxLanguage(language), null);
});

test('the actual lazy grammars preserve every original byte for common code languages', async () => {
  const examples = {
    typescript: 'const greeting: string = "你好";\n', javascript: 'const value = 7; // comment\n',
    json: '{"message":"中文", "count": 2}\n', bash: 'printf "%s\\n" "$PATH"\n',
    python: 'def greeting(name):\n    return "hello " + name\n', css: '.message { color: red; }\n',
    html: '<script>alert("example")</script><div>中文</div>\n',
    jsx: 'const view = <section title="test">Hello</section>;\n', tsx: 'const view: JSX.Element = <section>Hello</section>;\n',
  };
  for (const [language, source] of Object.entries(examples)) {
    const tokens = await highlightSyntax(source, language);
    assert.ok(tokens?.some(token => typeof token !== 'string'), `${language} has real grammar tokens`);
    assert.equal(flatten(tokens), source, `${language} preserves source for display and copy`);
  }
});

test('token rendering uses escaped React text and never turns code examples into executable HTML', async () => {
  const source = '<script>alert("example")</script><img src="https://example.invalid/x" onerror="alert(1)">\n';
  const tokens = await highlightSyntax(source, 'html');
  const html = renderToStaticMarkup(createElement('code', null, syntaxTokenNodes(tokens)));
  assert.match(html, /syntax-token/);
  assert.doesNotMatch(html, /<script|<img|<iframe| onerror=/);
  assert.match(html, /&lt;/); assert.equal(flatten(tokens), source);
});

test('unknown and oversized code stay plain without loading or tokenizing a grammar', async () => {
  let loads = 0;
  const highlight = createSyntaxHighlighter(async () => { loads++; throw new Error('must not load'); });
  assert.equal(await highlight('unregistered example', 'unknown'), null);
  assert.equal(await highlight('x'.repeat(SYNTAX_SOURCE_LIMIT + 1), 'typescript'), null);
  assert.equal(await highlight('', 'typescript'), null);
  assert.equal(loads, 0);
});

test('language loading and tokenizer failures fall back to plain text without uncaught errors or repeated loads', async () => {
  let loads = 0;
  const failing = createSyntaxHighlighter(async () => { loads++; throw new Error('offline chunk'); });
  assert.deepEqual(await Promise.all([failing('first', 'typescript'), failing('second', 'ts')]), [null, null]);
  assert.equal(await failing('third', 'ts'), null); assert.equal(loads, 1);
  const invalidGrammar = createSyntaxHighlighter(async () => ({ grammar: {}, prism: { tokenize() { throw new Error('parser error'); } } }));
  assert.equal(await invalidGrammar('source unchanged', 'json'), null);
});

test('the actual Markdown component keeps the code label, original escaped source and its copy control on first render', () => {
  const html = renderToStaticMarkup(createElement(MessageMarkdown, { threadId: 'synthetic-thread', text: '```typescript\nconst name: string = "<script>";\n```' }));
  assert.match(html, /<span>typescript<\/span>/); assert.match(html, /aria-label="复制代码"/);
  assert.match(html, /<pre[^>]*tabindex="0"[^>]*><code class="language-typescript">/);
  assert.match(html, /const name: string = &quot;&lt;script&gt;&quot;;/); assert.doesNotMatch(html, /<script>/);
});
