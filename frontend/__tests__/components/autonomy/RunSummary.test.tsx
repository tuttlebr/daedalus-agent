import { renderToStaticMarkup } from 'react-dom/server';

import { RunSummary } from '@/components/autonomy/RunSummary';

import { expect, it } from 'vitest';

function render(summary: string) {
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(<RunSummary summary={summary} />);
  return container;
}

const overview = 'Three of four services passed the overnight check.';
const first =
  'the overnight export stopped while copying archive-2026.12.28.tar.gz to storage. The source file is still available on the original server.';
const second =
  'the upload service reported a timeout at 03:04 UTC while waiting for the database to respond on its usual port.';
const closing =
  'The remaining checks returned the same results as yesterday. The next scheduled check will retry the connection.';
const report = `${overview} Two findings: (1) ${first} (2) ${second} ${closing}`;

it('separates numbered findings from the overview and closing notes in a dense plain report', () => {
  const result = render(report);
  expect(
    Array.from(result.querySelectorAll('ol > li'), (li) => li.textContent),
  ).toEqual([first, second]);
  expect(result.querySelector('p')?.textContent).toBe(overview);
  expect(result.querySelector('ol')?.previousElementSibling?.textContent).toBe(
    'Two findings:',
  );
  expect(result.querySelector('ol')?.nextElementSibling?.textContent).toBe(
    'The remaining checks returned the same results as yesterday.',
  );
  expect(result.textContent).toContain('will retry the connection.');
});

it('keeps ambiguous numbering literal and never parses new paragraphs as markup', () => {
  const result = render(report.replace('(2)', '(4)') + ' # Literal text.');
  expect(result.querySelector('ol, h1')).toBeNull();
  expect(result.textContent).toContain('(4)');
  expect(result.textContent).toContain('# Literal text.');
  expect(result.querySelectorAll('p').length).toBeGreaterThan(1);
});

it('preserves all the words of plain prose without inventing a list', () => {
  const text = [overview, first, second, closing].join(' ');
  const result = render(text);
  expect(result.querySelector('ol, ul')).toBeNull();
  expect(
    Array.from(result.querySelectorAll('p'), (p) => p.textContent).join(' '),
  ).toBe(text);
});

it.each([
  'Two findings: (1) first (2) second.',
  report.replace(' Two findings', '\nTwo findings'),
  `**Overview** ${report}`,
  `<em>Overview</em> ${report}`,
  `\`${report}\``,
])('preserves short or already formatted reports (%#)', (summary) => {
  const result = render(summary);
  expect(result.querySelector('ol')).toBeNull();
  expect(result.querySelectorAll('p')).toHaveLength(1);
  expect(result.textContent).toContain('(1)');
  expect(result.textContent).toContain('(2)');
});
