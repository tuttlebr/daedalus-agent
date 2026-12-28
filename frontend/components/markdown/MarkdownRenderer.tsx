import { FC, memo } from 'react';
import ReactMarkdown, { Options } from 'react-markdown';

import { remarkLatexDelimiters } from '@/utils/app/latexNormalizer';
import { remarkSearchResults } from '@/utils/app/remarkSearchResults';
import { sanitizeSchema } from '@/utils/app/sanitizeSchema';

import { getReactMarkDownCustomComponents } from './CustomComponents';

import rehypeKatex from 'rehype-katex';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

interface MarkdownRendererProps extends Omit<Options, 'children'> {
  content: string;
  messageIndex?: number;
  messageId?: string;
  className?: string;
  allowHtml?: boolean;
  isStreaming?: boolean;
  enableMath?: boolean;
}

/**
 * Enhanced Markdown Renderer with full LaTeX/Math support
 *
 * Features:
 * - GitHub Flavored Markdown (tables, task lists, strikethrough, etc.)
 * - Explicit LaTeX math via KaTeX; single dollar signs remain literal prices
 * - Code syntax highlighting
 * - Tables with proper styling
 * - Custom components (images, videos, charts)
 * - Dark mode support
 * - Mobile responsive
 *
 * @example
 * // Basic usage
 * <MarkdownRenderer content="# Hello **World**" />
 *
 * @example
 * // With math
 * <MarkdownRenderer
 *   content="The quadratic formula: \(x = \frac{-b \pm \sqrt{b^2-4ac}}{2a}\)"
 *   enableMath={true}
 * />
 *
 * @example
 * // Display math (block)
 * <MarkdownRenderer content="$$\int_{0}^{\infty} e^{-x^2} dx = \frac{\sqrt{\pi}}{2}$$" />
 */
export const MarkdownRenderer: FC<MarkdownRendererProps> = memo(
  ({
    content,
    messageIndex = 0,
    messageId = '',
    className = 'prose dark:prose-invert max-w-none',
    allowHtml = true,
    isStreaming = false,
    enableMath = true,
    remarkPlugins: extraRemarkPlugins,
    ...props
  }) => {
    // Build rehype plugins
    const rehypePlugins: any[] = allowHtml
      ? [rehypeRaw, [rehypeSanitize, sanitizeSchema]]
      : [];
    if (enableMath) {
      rehypePlugins.push(rehypeKatex);
    }

    // Build remark plugins
    const remarkPlugins: any[] = [remarkGfm];
    if (enableMath) {
      remarkPlugins.push(
        [remarkMath, { singleDollarTextMath: false }],
        remarkLatexDelimiters,
      );
    }
    if (allowHtml) {
      remarkPlugins.push(remarkSearchResults);
    }
    if (extraRemarkPlugins) remarkPlugins.push(...extraRemarkPlugins);

    return (
      <ReactMarkdown
        className={className}
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        linkTarget="_blank"
        components={getReactMarkDownCustomComponents(
          messageIndex,
          messageId,
          isStreaming,
        )}
        {...props}
      >
        {content}
      </ReactMarkdown>
    );
  },
  (prevProps, nextProps) => {
    return (
      prevProps.content === nextProps.content &&
      prevProps.messageIndex === nextProps.messageIndex &&
      prevProps.messageId === nextProps.messageId &&
      prevProps.className === nextProps.className &&
      prevProps.allowHtml === nextProps.allowHtml &&
      prevProps.remarkPlugins === nextProps.remarkPlugins &&
      prevProps.isStreaming === nextProps.isStreaming &&
      prevProps.enableMath === nextProps.enableMath
    );
  },
);

MarkdownRenderer.displayName = 'MarkdownRenderer';
