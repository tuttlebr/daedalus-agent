import type { Paragraph, Root } from 'mdast';

function paragraph(value: string): Paragraph {
  return { type: 'paragraph', children: [{ type: 'text', value }] };
}

function sentences(value: string) {
  const segments = new Intl.Segmenter('en', { granularity: 'sentence' });
  return Array.from(segments.segment(value), ({ segment }) =>
    paragraph(segment.trim()),
  );
}

/** Some saved reports contain an entire briefing on one line. Work on the
 * parsed text so a new line can never turn a literal into Markdown or HTML. */
export function remarkRunSummary() {
  return (tree: Root) => {
    const [block] = tree.children;
    if (
      tree.children.length !== 1 ||
      block.type !== 'paragraph' ||
      block.children.length !== 1 ||
      block.children[0].type !== 'text'
    )
      return;
    const text = block.children[0].value;
    if (
      text.length < 400 ||
      /[\r\n]/.test(text) ||
      typeof Intl.Segmenter !== 'function'
    )
      return;

    // Only infer a list when the author supplied consecutive numbers.
    const markers = Array.from(text.matchAll(/(?:^|\s)\((\d+)\)\s+(?=\S)/g));
    const intro = text.slice(0, markers[0]?.index).trim();
    if (
      markers.length < 2 ||
      (intro && !intro.endsWith(':')) ||
      markers.some((marker, index) => marker[1] !== String(index + 1))
    ) {
      tree.children = sentences(text);
      return;
    }

    const items = markers.map((marker, index) =>
      text
        .slice(marker.index + marker[0].length, markers[index + 1]?.index)
        .trim(),
    );
    // There is no explicit end marker. Stop at the first sentence boundary
    // after the last number so closing notes don't get folded into the list.
    const [last, ...closing] = sentences(items[items.length - 1]);
    tree.children = [
      ...sentences(intro),
      {
        type: 'list',
        ordered: true,
        children: items.map((item, index) => ({
          type: 'listItem',
          children: [index === items.length - 1 ? last : paragraph(item)],
        })),
      },
      ...closing,
    ];
  };
}
