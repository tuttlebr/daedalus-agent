import { sanitizeSchema } from '@/utils/app/sanitizeSchema';

import rehypeSanitize from 'rehype-sanitize';
import { describe, expect, it } from 'vitest';

const sanitize = rehypeSanitize(sanitizeSchema);
type Element = Extract<
  Parameters<typeof sanitize>[0]['children'][number],
  { type: 'element' }
>;

function element(
  tagName: string,
  properties: Element['properties'] = {},
  children: Element['children'] = [],
): Element {
  return { type: 'element', tagName, properties, children };
}

function clean(...children: Element[]) {
  return sanitize({ type: 'root', children }).children;
}

describe('sanitizing model HTML', () => {
  it('keeps math notation and only renderer-owned wrapper classes', () => {
    const notation = [
      'semantics',
      'mrow',
      'mi',
      'mo',
      'mn',
      'ms',
      'mtext',
      'mspace',
      'msup',
      'msub',
      'msubsup',
      'mfrac',
      'mroot',
      'msqrt',
      'mtable',
      'mtr',
      'mtd',
      'mover',
      'munder',
      'munderover',
      'menclose',
      'mphantom',
      'mpadded',
    ].map((tag) => element(tag));
    const math = element(
      'math',
      { xmlns: 'http://www.w3.org/1998/Math/MathML', display: 'block' },
      [
        ...notation,
        element('annotation', { encoding: 'application/x-tex' }),
        element('annotation-xml', { encoding: 'application/mathml+xml' }),
      ],
    );
    for (const [tag, mode] of [
      ['span', 'math-inline'],
      ['div', 'math-display'],
    ]) {
      const classes = ['math', mode];
      const wrapped = element(
        tag,
        {
          className: ['fixed', ...classes, 'opacity-0'],
          style: 'position:fixed',
        },
        [math],
      );
      expect(clean(wrapped)).toEqual([
        element(tag, { className: classes }, [math]),
      ]);
    }
  });

  it('preserves table structure, sections and embedded results', () => {
    const cell = { align: 'left', valign: 'top', colSpan: 2, rowSpan: 1 };
    const table = element('table', {}, [
      element('colgroup', { span: 2 }, [element('col', { span: 2 })]),
      element('thead', {}, [
        element('tr', {}, [element('th', { ...cell, scope: 'col' })]),
      ]),
      element('tbody', {}, [element('tr', {}, [element('td', cell)])]),
      element('tfoot'),
    ]);
    const content = [
      table,
      ...[
        'details',
        'summary',
        'figure',
        'figcaption',
        'chart',
        'searchresults',
        'section',
        'article',
        'aside',
        'nav',
        'header',
        'footer',
        'main',
        'address',
        'u',
        'bdi',
      ].map((tag) => element(tag)),
      element('data', { value: '7' }),
      element('progress', { value: 2, max: 5 }),
      element('meter', {
        value: 3,
        min: 1,
        max: 5,
        low: 2,
        high: 4,
        optimum: 3,
      }),
      element('q', { cite: 'https://example.test' }),
      element('output', {
        for: 'total',
        role: 'status',
        'aria-hidden': 'false',
      }),
    ];
    expect(clean(...content)).toEqual(content);
  });

  it('removes entire active subtrees, including their text', () => {
    const unsafe = [
      'script',
      'style',
      'iframe',
      'object',
      'embed',
      'form',
      'textarea',
      'button',
    ].map((tag) => element(tag, {}, [{ type: 'text', value: 'discard me' }]));
    expect(clean(...unsafe)).toEqual([]);
  });

  it('restricts standalone inputs to disabled task-list checkboxes', () => {
    const [input] = clean(
      element('input', { type: 'text', onFocus: 'run()', disabled: false }),
    );
    expect(input).toMatchObject({
      tagName: 'input',
      properties: { type: 'checkbox', disabled: true },
    });
    expect(input).not.toHaveProperty('properties.onFocus');
  });

  it('preserves safe media, relative downloads and contact links', () => {
    const content = [
      element('img', {
        src: '/api/images/1',
        alt: 'Photo',
        title: 'Example',
        width: 40,
        height: 30,
        loading: 'lazy',
      }),
      element(
        'video',
        {
          src: 'https://example.test/clip',
          controls: true,
          controlsList: 'nodownload',
          poster: '/poster',
          preload: 'none',
          width: 80,
          height: 60,
          muted: true,
          loop: true,
          playsinline: true,
        },
        [
          element('source', {
            src: 'http://example.test/clip',
            type: 'video/mp4',
          }),
        ],
      ),
      ...[
        '/files/report',
        'http://example.test',
        'https://example.test',
        'mailto:hello@example.test',
      ].map((href) =>
        element('a', {
          href,
          title: 'Link',
          target: '_blank',
          rel: ['noopener'],
        }),
      ),
    ];
    expect(clean(...content)).toEqual(content);
  });

  it('drops unsafe URLs and event handlers without losing surrounding content', () => {
    const link = element('a', {
      href: 'javascript:run()',
      onClick: 'run()',
      title: 'Link',
    });
    const image = element('img', {
      src: 'data:text/html,unsafe',
      onError: 'run()',
      alt: 'Photo',
    });
    const source = element('source', {
      src: 'javascript:run()',
      type: 'video/mp4',
    });
    expect(clean(link, image, source)).toEqual([
      element('a', { title: 'Link' }),
      element('img', { alt: 'Photo' }),
      element('source', { type: 'video/mp4' }),
    ]);
  });
});
