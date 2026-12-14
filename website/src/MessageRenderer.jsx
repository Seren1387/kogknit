// Safe Markdown presentation for imported conversation text. Original strings
// stay untouched; ReactMarkdown does not execute raw HTML from history.

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";

function CodeBlock({ language, text, children, onAddCode }) {
  async function copy() { await navigator.clipboard?.writeText(text); }
  return <div className="code-block"><div className="code-block-toolbar"><span>{language || "text"}</span><div><button type="button" onClick={copy}>Copy</button>{onAddCode && <button type="button" onClick={() => onAddCode(text, language)}>＋</button>}</div></div><pre>{children}</pre></div>;
}

export default function MessageRenderer({ text, onAddCode }) {
  return <div className="markdown-message"><ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]} skipHtml
    components={{
      a: ({ href, children }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
      pre: ({ children }) => {
        const code = Array.isArray(children) ? children[0] : children;
        const className = code?.props?.className ?? "";
        const language = className.match(/language-([\w+-]+)/)?.[1] ?? "";
        const rawText = String(code?.props?.children ?? "").replace(/\n$/, "");
        return <CodeBlock language={language} text={rawText} onAddCode={onAddCode}>{children}</CodeBlock>;
      },
      code: ({ className, children }) => className
        ? <code className={className}>{children}</code>
        : <code className="inline-code">{children}</code>,
    }}
  >{String(text ?? "")}</ReactMarkdown></div>;
}
