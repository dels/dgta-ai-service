import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MessageList, type DisplayMessage } from './MessageList.js';

function renderWithMessage(content: string, citations?: DisplayMessage['citations']) {
  const messages: DisplayMessage[] = [{ id: 'm1', role: 'ASSISTANT', content, ...(citations ? { citations } : {}) }];
  return render(<MessageList messages={messages} isLoadingHistory={false} />);
}

describe('MessageList sanitization', () => {
  it('never renders a <script> tag from message content, and never executes it', () => {
    renderWithMessage('Hallo <script>window.__pwned = true;</script> Welt');

    expect(document.querySelector('script')).toBeNull();
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  it('never renders an onerror-bearing <img> from message content', () => {
    renderWithMessage('<img src="x" onerror="window.__pwned2 = true;">');

    // Unconditional: react-markdown without rehype-raw never parses this as
    // a real <img> element at all (raw HTML in the markdown source is
    // escaped to plain text), so no <img> of any kind should exist here —
    // a conditional check would pass just as well if this test's own
    // premise silently stopped holding.
    expect(document.querySelector('img')).toBeNull();
    expect((window as unknown as { __pwned2?: boolean }).__pwned2).toBeUndefined();
  });

  it('strips a javascript: URL from a markdown link (real AST path, not raw HTML passthrough)', () => {
    renderWithMessage('[Hier klicken](javascript:window.__pwned3=true)');

    // Unconditional: no <a> anywhere in the document may carry a
    // javascript: href, regardless of whether rehype-sanitize's default
    // schema dropped the href attribute, the whole <a>, or left the text
    // as a plain (non-clickable) node — the text itself surviving is fine,
    // an executable href surviving is not.
    expect(document.querySelector('a[href^="javascript:" i]')).toBeNull();
    expect(screen.getByText('Hier klicken')).toBeInTheDocument();
  });

  it('renders ordinary markdown (bold, list) as real elements', () => {
    renderWithMessage('**wichtig** und:\n\n- eins\n- zwei');

    expect(document.querySelector('strong')?.textContent).toBe('wichtig');
    expect(document.querySelectorAll('li')).toHaveLength(2);
  });

  it('renders a citation with an http(s) url as a real, clickable link', () => {
    renderWithMessage('Antwort mit Quelle.', [{ title: 'Beispielquelle', url: 'https://example.org/artikel' }]);

    const link = screen.getByRole('link', { name: 'Beispielquelle' });
    expect(link.getAttribute('href')).toBe('https://example.org/artikel');
  });

  it('renders a citation with a javascript: url as plain, non-clickable text', () => {
    renderWithMessage('Antwort mit unsicherer Quelle.', [
      { title: 'Unsichere Quelle', url: 'javascript:window.__pwned4=true' },
    ]);

    expect(screen.queryByRole('link', { name: 'Unsichere Quelle' })).not.toBeInTheDocument();
    expect(screen.getByText('Unsichere Quelle')).toBeInTheDocument();
    expect(document.querySelector('a[href^="javascript:" i]')).toBeNull();
  });
});
