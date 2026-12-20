import { useEffect, useRef, useState } from 'react';

// Slightly longer than a 50 ms batch to absorb jitter. A delayed frame
// catches up by elapsed time, regardless of how many tokens arrived.
const REVEAL_MS = 72;
const MAX_ANIMATED_APPEND = 256;
const graphemes =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/** Only the growing text node updates between Markdown parses. */
export function StreamingText({ text }: { text: string }) {
  const [visible, setVisible] = useState(text);
  const progress = useRef({ target: text, end: text.length });

  useEffect(() => {
    const { target, end } = progress.current;
    if (text === target && end === text.length) return;
    progress.current.target = text;
    const pending = text.length - end;
    const show = (next: number) => {
      progress.current.end = next;
      setVisible(text.slice(0, next));
    };

    // Show corrections and large reconnect snapshots immediately. Mounting
    // a conversation always starts with all available text.
    if (
      pending <= 1 ||
      pending > MAX_ANIMATED_APPEND ||
      !text.startsWith(target) ||
      !graphemes ||
      document.hidden ||
      window.matchMedia?.('(prefers-reduced-motion: reduce), (update: slow)')
        .matches
    ) {
      show(text.length);
      return;
    }

    const segments = graphemes.segment(text);
    const start = performance.now();
    let frame: number;
    const advance = (now: number) => {
      const elapsed = now - start;
      if (elapsed >= REVEAL_MS || document.hidden) {
        show(text.length);
        return;
      }
      const count = Math.max(1, Math.ceil((pending * elapsed) / REVEAL_MS));
      // Offsets are UTF-16. Keep emoji, accents and joined glyphs together.
      const segment = segments.containing(end + count - 1);
      const next = segment
        ? segment.index + segment.segment.length
        : text.length;
      show(next);
      if (next < text.length) frame = requestAnimationFrame(advance);
    };
    frame = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(frame);
  }, [text]);

  return <>{text.startsWith(visible) ? visible : text}</>;
}
