import { useRef, useState, type HTMLAttributes, type ImgHTMLAttributes } from "react";
import { ChatPicture } from "./ChatPicture";
import { Check, Copy, ImageIcon } from "lucide-react";
import Markdown, { MarkdownHooks, type Components, type ExtraProps } from "react-markdown";
import type { Element, Root } from "hast";
import type { VFile } from "vfile";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkBreaks from "remark-breaks";
import chatEmphasis from "./chatEmphasis";

// Load renderers from parsed code nodes, so shell variables and quoted delimiters stay cheap.
function formatBlocks() {
  return async (tree: Root, file: VFile) => {
    let math = false;
    let highlight = false;
    function scan(parent: Root | Element) {
      for (const node of parent.children) {
        if (node.type !== "element") continue;
        if (node.tagName !== "code") { scan(node); continue; }
        const classes = node.properties.className;
        if (!Array.isArray(classes)) continue;
        if (classes.includes("language-math")) math = true;
        else if (classes.some(name => String(name).startsWith("language-"))) highlight = true;
      }
    }
    scan(tree);
    // A missing optional chunk should leave a readable code block, including when offline.
    const [formula, code] = await Promise.all([
      math ? import("./chatMath").catch(() => undefined) : undefined,
      highlight ? import("./chatHighlight").catch(() => undefined) : undefined,
    ]);
    formula?.default(tree, file);
    code?.default(tree, file);
  };
}

const standard = [remarkGfm, remarkMath, chatEmphasis];
const withBreaks = [...standard, remarkBreaks];
const optionalBlocks = [formatBlocks];

function CodeBlock({ node, children }: HTMLAttributes<HTMLPreElement> & ExtraProps) {
  const pre = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const code = node?.children.find(child => child.type === "element" && child.tagName === "code");
  const classes = code?.type === "element" ? code.properties.className : undefined;
  const language = Array.isArray(classes) ? classes.find(value => typeof value === "string" && value.startsWith("language-")) : undefined;
  async function copy() {
    if (!pre.current) return;
    try {
      await navigator.clipboard.writeText(pre.current.textContent?.replace(/\n$/, "") ?? "");
      setCopied(true);
      setCopyFailed(false);
    } catch {
      if (pre.current) {
        const range = document.createRange();
        range.selectNodeContents(pre.current);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
      }
      setCopyFailed(true);
    }
  }
  return <div className="chat-code">
    <div className="chat-code-header">
      <span>{typeof language === "string" ? language.slice(9) : "代码"}</span>
      <button type="button" onClick={() => void copy()} aria-label="复制代码">
        {copied ? <Check size={13} /> : <Copy size={13} />}{copied ? "已复制" : copyFailed ? "已选中代码" : "复制"}
      </button>
    </div>
    <pre ref={pre}>{children}</pre>
  </div>;
}

function MessageImage({ alt, src }: ImgHTMLAttributes<HTMLImageElement> & ExtraProps) {
  const [show, setShow] = useState(false);
  if (!src || !/^https?:\/\//i.test(src)) return <>{alt || "图片"}</>;
  return show
    ? <span className="chat-markdown-image"><ChatPicture key={src} src={src} alt={alt || "消息图片"} onError={()=>setShow(false)}/></span>
    : <button type="button" className="chat-load-image" onClick={() => setShow(true)}><ImageIcon size={15} />{alt ? `查看图片 · ${alt}` : "查看图片"}</button>;
}

const components: Components = {
  img: MessageImage,
  pre: CodeBlock,
  table: ({ children }) => <div className="chat-table" tabIndex={0}><table>{children}</table></div>,
  a: ({ href, children }) => /^https?:\/\//i.test(href ?? "") ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <>{children}</>,
};

export default function ChatMarkdown({ text, preserveLines, textOnly }: { text: string; preserveLines: boolean; textOnly?: boolean }) {
  const props = { skipHtml: true, disallowedElements: textOnly ? ["img"] : undefined, components,
    remarkPlugins: preserveLines ? withBreaks : standard, children: text };
  return <div className="chat-text chat-markdown">
    {/\$|`{3}|~{3}/.test(text)
      ? <MarkdownHooks {...props} rehypePlugins={optionalBlocks} fallback={textOnly ? null : text} />
      : <Markdown {...props} />}
  </div>;
}
