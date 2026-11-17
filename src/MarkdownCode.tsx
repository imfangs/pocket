import { t, useLocale } from "./i18n";
import { Children, isValidElement, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import CopyButton from "./CopyButton";
import MermaidBlock from "./MermaidBlock";
import { codeSelectionProtected, highlightSyntax, type SyntaxToken } from "./syntaxHighlight";
import "./syntax-highlight.css";

function plainText(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number")
        return String(child);
      return isValidElement<{ children?: ReactNode }>(child)
        ? plainText(child.props.children)
        : "";
    })
    .join("");
}
export function syntaxTokenNodes(tokens: SyntaxToken[]): ReactNode[] {
  return tokens.map((token, index) => typeof token === "string" ? token :
    <span key={index} className={`syntax-token syntax-${token.type.replace(/[^a-z0-9-]/gi, "")}`}>{syntaxTokenNodes(token.content)}</span>);
}

function HighlightedCode({ source, language, scopeKey, className }: { source: string; language?: string; scopeKey?: string; className?: string }) {
  const pre = useRef<HTMLPreElement>(null);
  const horizontalPosition = useRef(0);
  const committed = useRef<{ source: string; language: string | undefined; scopeKey: string | undefined; nodes: ReactNode; highlighted: boolean } | null>(null);
  const [result, setResult] = useState<{ source: string; language: string | undefined; scopeKey: string | undefined; tokens: SyntaxToken[] | null } | null>(null);
  const [, selectionChanged] = useState(0);
  useEffect(() => {
    let live = true;
    void highlightSyntax(source, language).then(tokens => { if (live) setResult({ source, language, scopeKey, tokens }); });
    return () => { live = false; };
  }, [source, language, scopeKey]);
  useEffect(() => {
    const document = pre.current?.ownerDocument;
    if (!document) return;
    let protectedBefore = codeSelectionProtected(pre.current);
    const changed = () => {
      const protectedNow = codeSelectionProtected(pre.current);
      if (protectedNow !== protectedBefore) selectionChanged(value => value + 1);
      protectedBefore = protectedNow;
    };
    document.addEventListener("selectionchange", changed);
    return () => document.removeEventListener("selectionchange", changed);
  }, []);

  const previous = committed.current;
  // Only streaming growth within this same source can preserve old displayed
  // nodes. A new thread, language or replacement source must not inherit them.
  const continuingSource = !!previous && previous.scopeKey === scopeKey && previous.language === language &&
    source.startsWith(previous.source);
  if (previous && !continuingSource) horizontalPosition.current = 0;
  const held = continuingSource && codeSelectionProtected(pre.current);
  const highlighted = result?.source === source && result.language === language && result.scopeKey === scopeKey && !!result.tokens;
  const snapshot = held ? previous! : { source, language, scopeKey,
    nodes: highlighted ? syntaxTokenNodes(result.tokens!) : source, highlighted };
  useLayoutEffect(() => {
    committed.current = snapshot;
    // Token colors never change code geometry; preserve the reader's explicit
    // horizontal position even when plain text becomes nested token spans.
    if (pre.current) pre.current.scrollLeft = horizontalPosition.current;
  });
  return <pre ref={pre} tabIndex={0} onScroll={event => { horizontalPosition.current = event.currentTarget.scrollLeft; }}
    data-syntax-state={held ? "deferred" : snapshot.highlighted ? "highlighted" : "plain"}>
    <code className={className}>{snapshot.nodes}</code>
  </pre>;
}

export default function MarkdownCode({ children, scopeKey }: { children?: ReactNode; scopeKey?: string }) {
  useLocale();
  const code = Children.toArray(children).find((child) =>
    isValidElement(child),
  );
  const language = isValidElement<{ className?: string }>(code)
    ? code.props.className?.match(/language-([^\s]+)/)?.[1]
    : undefined;
  if (language?.toLowerCase() === "mermaid") {
    const complete = isValidElement<{ "data-mermaid-closed"?: string }>(code) && code.props["data-mermaid-closed"] === "true";
    return <MermaidBlock source={plainText(children).replace(/\n$/, "")} complete={complete} />;
  }
  const source = plainText(children);
  const className = isValidElement<{ className?: string }>(code) ? code.props.className : undefined;
  return (
    <div className="code-block">
      <div className="code-block-header">
        <span>{language || t("代码")}</span>
        <CopyButton label={t("复制代码")} text={source} />
      </div>
      <HighlightedCode source={source} language={language} scopeKey={scopeKey} className={className} />
    </div>
  );
}
