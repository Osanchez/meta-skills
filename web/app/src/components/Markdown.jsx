/**
 * Markdown.jsx — the one place we render markdown text as formatted content.
 *
 * Used for two ground-truth surfaces: the GitHub PR body on the Review page, and the raw SKILL.md
 * in the Skills viewer. Both are markdown at the source; rendering them as plain text (the old
 * `whitespace-pre-line` / `<pre>`) showed `## Summary` and `- item` literally.
 *
 * react-markdown escapes raw HTML by default — it never injects a PR body's `<script>` — so no
 * dangerouslySetInnerHTML and no separate sanitizer is needed. remark-gfm adds tables, task lists,
 * strikethrough and autolinks. Every element is styled with the app's own tokens rather than a
 * prose plugin, so it matches the surrounding UI in both themes.
 */

import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

// Compact by default (Review's PR body); `size="doc"` is the roomier SKILL.md viewer.
function scale(size) {
  const doc = size === 'doc';
  return {
    h1: doc ? 'text-lg font-display font-semibold text-ink mt-5 mb-2 first:mt-0' : 'text-sm font-semibold text-ink mt-3 mb-1 first:mt-0',
    h2: doc ? 'text-base font-display font-semibold text-ink mt-5 mb-2 first:mt-0' : 'text-[13px] font-semibold text-ink mt-3 mb-1 first:mt-0',
    h3: doc ? 'text-sm font-semibold text-ink mt-4 mb-1.5' : 'text-xs font-semibold text-ink mt-2.5 mb-1',
    p: doc ? 'text-sm text-muted leading-relaxed my-2' : 'text-sm text-muted leading-relaxed my-1.5',
    list: doc ? 'my-2 pl-5 space-y-1' : 'my-1.5 pl-4 space-y-0.5',
    li: doc ? 'text-sm text-muted leading-relaxed' : 'text-sm text-muted leading-snug',
    code: 'font-mono text-[0.85em] rounded bg-bg border border-hair px-1 py-0.5 text-ink',
    pre: doc ? 'my-3 overflow-auto rounded-xl2 border border-hair bg-bg p-3' : 'my-2 overflow-auto rounded-lg border border-hair bg-bg p-2.5',
  };
}

export default function Markdown({ children, size = 'compact', className = '' }) {
  if (!children) return null;
  const s = scale(size);
  return (
    <div className={className}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: ({ node, ...p }) => <h1 className={s.h1} {...p} />,
          h2: ({ node, ...p }) => <h2 className={s.h2} {...p} />,
          h3: ({ node, ...p }) => <h3 className={s.h3} {...p} />,
          h4: ({ node, ...p }) => <h4 className={s.h3} {...p} />,
          p: ({ node, ...p }) => <p className={s.p} {...p} />,
          a: ({ node, ...p }) => <a className="text-accent underline underline-offset-2 hover:opacity-80" target="_blank" rel="noreferrer noopener" {...p} />,
          strong: ({ node, ...p }) => <strong className="font-semibold text-ink" {...p} />,
          em: ({ node, ...p }) => <em className="italic" {...p} />,
          ul: ({ node, ...p }) => <ul className={`list-disc ${s.list}`} {...p} />,
          ol: ({ node, ...p }) => <ol className={`list-decimal ${s.list}`} {...p} />,
          li: ({ node, ...p }) => <li className={s.li} {...p} />,
          blockquote: ({ node, ...p }) => <blockquote className="my-2 border-l-2 border-hair-strong pl-3 text-muted italic" {...p} />,
          hr: () => <hr className="my-4 border-hair" />,
          // Inline code vs fenced block: react-markdown flags fenced code with a language class.
          code: ({ node, inline, className: cls, children, ...p }) =>
            inline
              ? <code className={s.code} {...p}>{children}</code>
              : <code className={`font-mono text-[12px] leading-relaxed text-ink ${cls || ''}`} {...p}>{children}</code>,
          pre: ({ node, ...p }) => <pre className={s.pre} {...p} />,
          table: ({ node, ...p }) => <div className="my-2 overflow-auto"><table className="w-full text-sm border-collapse" {...p} /></div>,
          th: ({ node, ...p }) => <th className="border border-hair px-2 py-1 text-left font-semibold text-ink" {...p} />,
          td: ({ node, ...p }) => <td className="border border-hair px-2 py-1 text-muted align-top" {...p} />,
          img: ({ node, ...p }) => <img className="max-w-full rounded-lg my-2" {...p} />,
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
