import type { Grammar, Token, TokenStream } from "prismjs";

export type SyntaxToken = string | { type: string; content: SyntaxToken[] };
export type SyntaxLanguage = "markup" | "css" | "javascript" | "typescript" | "jsx" | "tsx" | "json" | "bash" | "python" | "sql" | "yaml";
type Tokenizer = { tokenize(source: string, grammar: Grammar): TokenStream; languages: Record<string, Grammar> };
type LoadedGrammar = { prism: Tokenizer; grammar: Grammar };

// Rendering long code as plain text remains useful. Keep regex tokenization
// bounded instead of turning a very large model reply into main-thread work.
export const SYNTAX_SOURCE_LIMIT = 64 * 1024;
const aliases: Record<string, SyntaxLanguage> = {
  html: "markup", xml: "markup", svg: "markup", markup: "markup",
  css: "css", js: "javascript", javascript: "javascript", ts: "typescript", typescript: "typescript",
  jsx: "jsx", tsx: "tsx", json: "json", bash: "bash", sh: "bash", shell: "bash", zsh: "bash",
  py: "python", python: "python", sql: "sql", yaml: "yaml", yml: "yaml",
};
export function syntaxLanguage(value?: string): SyntaxLanguage | null {
  const key = value?.trim().toLowerCase() ?? "";
  return Object.hasOwn(aliases, key) ? aliases[key] : null;
}

let prismPromise: Promise<Tokenizer> | undefined;
function loadPrism() {
  if (!prismPromise) {
    // Prism's automatic DOM highlighter would bypass React and selection
    // protection. Configure manual tokenization before the lazy import runs.
    const host = globalThis as unknown as { Prism?: { manual?: boolean; disableWorkerMessageHandler?: boolean } };
    host.Prism ??= {};
    host.Prism.manual = true;
    host.Prism.disableWorkerMessageHandler = true;
    prismPromise = import("prismjs").then(module => module.default as unknown as Tokenizer);
  }
  return prismPromise;
}
const languageLoads: Partial<Record<SyntaxLanguage, () => Promise<unknown>>> = {
  typescript: () => import("prismjs/components/prism-typescript.js"),
  jsx: () => import("prismjs/components/prism-jsx.js"),
  tsx: async () => {
    await Promise.all([import("prismjs/components/prism-typescript.js"), import("prismjs/components/prism-jsx.js")]);
    return import("prismjs/components/prism-tsx.js");
  },
  json: () => import("prismjs/components/prism-json.js"),
  bash: () => import("prismjs/components/prism-bash.js"),
  python: () => import("prismjs/components/prism-python.js"),
  sql: () => import("prismjs/components/prism-sql.js"),
  yaml: () => import("prismjs/components/prism-yaml.js"),
};
async function loadGrammar(language: SyntaxLanguage): Promise<LoadedGrammar> {
  const prism = await loadPrism();
  await languageLoads[language]?.();
  const grammar = prism.languages[language];
  if (!grammar) throw new Error("Syntax grammar unavailable");
  return { prism, grammar };
}

function tokenTree(value: TokenStream | Token): SyntaxToken[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(tokenTree);
  return [{ type: value.type, content: tokenTree(value.content) }];
}

export function createSyntaxHighlighter(load = loadGrammar) {
  const grammars = new Map<SyntaxLanguage, Promise<LoadedGrammar | null>>();
  return async (source: string, rawLanguage?: string): Promise<SyntaxToken[] | null> => {
    const language = syntaxLanguage(rawLanguage);
    if (!language || !source || source.length > SYNTAX_SOURCE_LIMIT) return null;
    let pending = grammars.get(language);
    if (!pending) {
      pending = Promise.resolve().then(() => load(language)).catch(() => null);
      grammars.set(language, pending);
    }
    const loaded = await pending;
    if (!loaded) return null;
    try { return tokenTree(loaded.prism.tokenize(source, loaded.grammar)); }
    catch { return null; }
  };
}
export const highlightSyntax = createSyntaxHighlighter();

export function codeSelectionProtected(element: HTMLElement | null): boolean {
  const selection = element?.ownerDocument.getSelection();
  if (!element || !selection || selection.isCollapsed) return false;
  try {
    for (let index = 0; index < selection.rangeCount; index++)
      if (selection.getRangeAt(index).intersectsNode(element)) return true;
  } catch { return element.contains(selection.anchorNode) || element.contains(selection.focusNode); }
  return false;
}
