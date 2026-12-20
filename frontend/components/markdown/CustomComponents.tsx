import { Children, memo, useMemo } from 'react';

import { isSandboxArtifactDownloadUrl } from '@/utils/app/sandboxArtifactDownload';
import { isEqual } from '@/utils/data/isEqual';
import { Logger } from '@/utils/logger';

import { ErrorBoundary } from '@/components/error/ErrorBoundary';
import { Image } from '@/components/markdown/Image';
import { LazyChart } from '@/components/markdown/LazyChart';
import { LazyCodeBlock } from '@/components/markdown/LazyCodeBlock';
import { LazyMermaidChart } from '@/components/markdown/LazyMermaidChart';
import { LazySearchResults } from '@/components/markdown/LazySearchResults';
import { SandboxArtifactLink } from '@/components/markdown/SandboxArtifactLink';
import { StreamingText } from '@/components/markdown/StreamingText';
import { Video } from '@/components/markdown/Video';

const logger = new Logger('CustomComponents');

// Type definitions for markdown components
type MarkdownComponentProps = {
  children?: React.ReactNode;
  href?: string;
  [key: string]: any;
};

// Rich blocks render untrusted model/tool JSON through third-party renderers.
// Contain their render failures to the block; the nearest boundary would
// otherwise replace the whole app, and the saved message would repeat it.
const RichBlockBoundary = ({
  source,
  label,
  children,
}: {
  source: string;
  label: string;
  children: React.ReactNode;
}) => (
  <ErrorBoundary
    resetKey={source}
    fallback={
      <p role="note" className="my-2 text-sm text-muted">
        {label} could not be displayed.
      </p>
    }
  >
    {children}
  </ErrorBoundary>
);

// React Markdown supplies an array of inline children. Only the trailing
// string can grow without changing the surrounding markup.
function prose(children: React.ReactNode, streaming: boolean) {
  if (!streaming || !Array.isArray(children)) return children;
  const tail = children.at(-1);
  if (typeof tail !== 'string') return children;
  return [
    ...children.slice(0, -1),
    <StreamingText key={children.length} text={tail} />,
  ];
}

export const getReactMarkDownCustomComponents = (
  _messageIndex = 0,
  _messageId = '',
  streaming = false,
) => {
  return useMemo(
    () => ({
      code: memo(
        ({
          node,
          inline,
          className,
          children,
          ...props
        }: {
          children: React.ReactNode;
          inline?: boolean;
          [key: string]: any;
        }) => {
          const childArray = Children.toArray(children);

          if (childArray.length > 0 && typeof childArray[0] === 'string') {
            const firstChild = childArray[0];
            if (firstChild === '▍') {
              return (
                <span className="animate-pulse cursor-default mt-1">▍</span>
              );
            }
            childArray[0] = firstChild.replace('`▍`', '▍');
          }

          const textContent = childArray
            .map((child) =>
              typeof child === 'string' || typeof child === 'number'
                ? String(child)
                : '',
            )
            .join('');

          const match = /language-(\w+)/.exec(className || '');

          // Handle inline code
          if (inline) {
            return (
              <code
                className="font-mono bg-panel px-1 py-0.5 rounded text-sm"
                {...props}
              >
                {childArray}
              </code>
            );
          }

          // Handle mermaid diagrams
          const detectedLang = (match && match.length > 1 && match[1]) || '';
          if (!streaming && detectedLang === 'mermaid') {
            return <LazyMermaidChart value={textContent.replace(/\n$/, '')} />;
          }

          // Handle code blocks
          return (
            <LazyCodeBlock
              language={detectedLang}
              value={textContent.replace(/\n$/, '')}
              isStreaming={streaming}
              {...props}
            />
          );
        },
        (prevProps, nextProps) => {
          return (
            prevProps.className === nextProps.className &&
            prevProps.inline === nextProps.inline &&
            isEqual(prevProps.children, nextProps.children)
          );
        },
      ),

      // A fenced block's <code> renders a complete code block or diagram with
      // its own frame and scroller; a surrounding <pre> would add another.
      pre: ({ node, children, ...props }: MarkdownComponentProps) => {
        const content = (node?.children || []).filter(
          (child: any) => child.type !== 'text' || child.value.trim(),
        );
        if (
          content.length === 1 &&
          content[0].type === 'element' &&
          content[0].tagName === 'code'
        ) {
          return <>{children}</>;
        }
        return <pre {...props}>{children}</pre>;
      },

      chart: memo(
        ({ children }: MarkdownComponentProps) => {
          try {
            const childArray = Children.toArray(children);
            const payloadString = childArray
              .map((child) =>
                typeof child === 'string' || typeof child === 'number'
                  ? String(child)
                  : '',
              )
              .join('')
              .replace(/\n/g, '');

            if (!payloadString) {
              return null;
            }

            const payload = JSON.parse(payloadString);
            return payload ? (
              <RichBlockBoundary source={payloadString} label="This chart">
                <LazyChart payload={payload} />
              </RichBlockBoundary>
            ) : null;
          } catch (error) {
            logger.error('Failed to parse chart payload:', error);
            return null;
          }
        },
        (
          prevProps: MarkdownComponentProps,
          nextProps: MarkdownComponentProps,
        ) => isEqual(prevProps.children, nextProps.children),
      ),

      searchresults: memo(
        ({ children }: MarkdownComponentProps) => {
          try {
            const childArray = Children.toArray(children);
            const payloadString = childArray
              .map((child) =>
                typeof child === 'string' || typeof child === 'number'
                  ? String(child)
                  : '',
              )
              .join('')
              .replace(/\n/g, '');

            if (!payloadString) {
              return null;
            }

            const payload = JSON.parse(payloadString);
            return payload ? (
              <RichBlockBoundary
                source={payloadString}
                label="These search results"
              >
                <LazySearchResults payload={payload} />
              </RichBlockBoundary>
            ) : null;
          } catch (error) {
            logger.error('Failed to parse search results payload:', error);
            return null;
          }
        },
        (
          prevProps: MarkdownComponentProps,
          nextProps: MarkdownComponentProps,
        ) => isEqual(prevProps.children, nextProps.children),
      ),

      table: memo(
        ({ children }: MarkdownComponentProps) => (
          // Wide tables scroll horizontally instead of crushing columns
          // into unreadable slivers on narrow screens.
          <div className="my-3 max-w-full overflow-x-auto overscroll-x-contain">
            <table className="min-w-full table-auto border-collapse">
              {children}
            </table>
          </div>
        ),
        (
          prevProps: MarkdownComponentProps,
          nextProps: MarkdownComponentProps,
        ) => isEqual(prevProps.children, nextProps.children),
      ),

      th: memo(
        ({ children }: MarkdownComponentProps) => (
          <th
            className="border bg-panel px-3 py-2 text-left font-semibold text-primary align-top"
            // Whole words set the column width; the wrapper scrolls instead.
            style={{ overflowWrap: 'break-word', whiteSpace: 'normal' }}
          >
            {children}
          </th>
        ),
        (
          prevProps: MarkdownComponentProps,
          nextProps: MarkdownComponentProps,
        ) => isEqual(prevProps.children, nextProps.children),
      ),

      td: memo(
        ({ children }: MarkdownComponentProps) => (
          <td
            className="border px-3 py-2 align-top"
            // Whole words set the column width; the wrapper scrolls instead.
            style={{ overflowWrap: 'break-word', whiteSpace: 'normal' }}
          >
            {children}
          </td>
        ),
        (
          prevProps: MarkdownComponentProps,
          nextProps: MarkdownComponentProps,
        ) => isEqual(prevProps.children, nextProps.children),
      ),

      a: memo(
        ({ href, children, node: _node, ...props }: MarkdownComponentProps) => {
          const className =
            'text-inherit underline underline-offset-2 font-medium';

          if (href && isSandboxArtifactDownloadUrl(href)) {
            return (
              <SandboxArtifactLink href={href} className={className} {...props}>
                {children}
              </SandboxArtifactLink>
            );
          }

          return (
            // react-markdown sets target="_blank" (linkTarget) but never rel —
            // force rel after {...props} to prevent reverse-tabnabbing on
            // model/tool-generated links (F-022).
            <a
              href={href}
              className={className}
              {...props}
              rel="noopener noreferrer"
            >
              {children}
            </a>
          );
        },
        (
          prevProps: MarkdownComponentProps,
          nextProps: MarkdownComponentProps,
        ) =>
          prevProps.href === nextProps.href &&
          prevProps.target === nextProps.target &&
          isEqual(prevProps.children, nextProps.children),
      ),

      li: memo(
        ({ children, ...props }: MarkdownComponentProps) => (
          <li className="leading-[1.35rem] mb-1 list-disc" {...props}>
            {prose(children, streaming)}
          </li>
        ),
        (
          prevProps: MarkdownComponentProps,
          nextProps: MarkdownComponentProps,
        ) => isEqual(prevProps.children, nextProps.children),
      ),

      sup: memo(
        ({ children, ...props }: MarkdownComponentProps) => {
          const validContent = Array.isArray(children)
            ? children
                .filter(
                  (child) =>
                    typeof child === 'string' &&
                    child.trim() &&
                    child.trim() !== ',',
                )
                .join('')
            : typeof children === 'string' &&
              children.trim() &&
              children.trim() !== ','
            ? children
            : null;

          return validContent ? (
            <sup
              className="text-xs bg-panel text-nvidia-green border border-nvidia-green-light/30 px-1 py-0.5 rounded-md shadow-sm"
              style={{
                fontWeight: 'bold',
                marginLeft: '2px',
                transform: 'translateY(-3px)',
                fontSize: '0.7rem',
              }}
              {...props}
            >
              {validContent}
            </sup>
          ) : null;
        },
        (prevProps, nextProps) =>
          isEqual(prevProps.children, nextProps.children),
      ),

      p: memo(
        ({
          children,
          ...props
        }: {
          children: React.ReactNode;
          [key: string]: any;
        }) => {
          return <p {...props}>{prose(children, streaming)}</p>;
        },
        (prevProps, nextProps) => {
          return isEqual(prevProps.children, nextProps.children);
        },
      ),

      h1: memo(
        ({ children, ...props }: MarkdownComponentProps) => (
          <h1
            className="text-3xl font-bold mt-6 mb-4 text-inherit border-b border-separator pb-2"
            {...props}
          >
            {prose(children, streaming)}
          </h1>
        ),
        (prevProps, nextProps) =>
          isEqual(prevProps.children, nextProps.children),
      ),

      h2: memo(
        ({ children, ...props }: MarkdownComponentProps) => (
          <h2 className="text-2xl font-bold mt-5 mb-3 text-inherit" {...props}>
            {prose(children, streaming)}
          </h2>
        ),
        (prevProps, nextProps) =>
          isEqual(prevProps.children, nextProps.children),
      ),

      h3: memo(
        ({ children, ...props }: MarkdownComponentProps) => (
          <h3
            className="text-xl font-semibold mt-4 mb-2 text-inherit"
            {...props}
          >
            {prose(children, streaming)}
          </h3>
        ),
        (prevProps, nextProps) =>
          isEqual(prevProps.children, nextProps.children),
      ),

      h4: memo(
        ({ children, ...props }: MarkdownComponentProps) => (
          <h4
            className="text-lg font-semibold mt-3 mb-2 text-inherit"
            {...props}
          >
            {prose(children, streaming)}
          </h4>
        ),
        (prevProps, nextProps) =>
          isEqual(prevProps.children, nextProps.children),
      ),

      blockquote: memo(
        ({ children, ...props }: MarkdownComponentProps) => (
          <blockquote
            className="border-l-4 border-nvidia-green dark:border-nvidia-green-bright pl-4 py-2 my-4 italic text-inherit bg-panel rounded-r"
            {...props}
          >
            {children}
          </blockquote>
        ),
        (prevProps, nextProps) =>
          isEqual(prevProps.children, nextProps.children),
      ),

      hr: memo(
        ({ ...props }) => (
          <hr className="my-6 border-t-2 border-separator" {...props} />
        ),
        () => true,
      ),

      ul: memo(
        ({ children, ...props }: MarkdownComponentProps) => (
          <ul className="list-disc list-outside ml-6 my-3 space-y-1" {...props}>
            {children}
          </ul>
        ),
        (prevProps, nextProps) =>
          isEqual(prevProps.children, nextProps.children),
      ),

      ol: memo(
        ({ children, ...props }: MarkdownComponentProps) => (
          <ol
            className="list-decimal list-outside ml-6 my-3 space-y-1"
            {...props}
          >
            {children}
          </ol>
        ),
        (prevProps, nextProps) =>
          isEqual(prevProps.children, nextProps.children),
      ),

      strong: memo(
        ({ children, ...props }: MarkdownComponentProps) => (
          <strong className="font-bold text-inherit" {...props}>
            {children}
          </strong>
        ),
        (prevProps, nextProps) =>
          isEqual(prevProps.children, nextProps.children),
      ),

      em: memo(
        ({ children, ...props }: MarkdownComponentProps) => (
          <em className="italic text-inherit" {...props}>
            {children}
          </em>
        ),
        (prevProps, nextProps) =>
          isEqual(prevProps.children, nextProps.children),
      ),

      del: memo(
        ({ children, ...props }: MarkdownComponentProps) => (
          <del className="line-through text-inherit" {...props}>
            {children}
          </del>
        ),
        (prevProps, nextProps) =>
          isEqual(prevProps.children, nextProps.children),
      ),

      img: memo(
        ({ alt, ...props }: MarkdownComponentProps) => (
          <Image alt={alt} {...props} />
        ),
        (prevProps, nextProps) => isEqual(prevProps, nextProps),
      ),
      video: memo(
        (props) => <Video {...props} />,
        (prevProps, nextProps) => isEqual(prevProps, nextProps),
      ),
    }),
    [streaming],
  );
};
