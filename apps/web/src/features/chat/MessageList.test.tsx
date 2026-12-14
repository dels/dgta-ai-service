import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MessageList, type DisplayMessage } from './MessageList.js';

function renderWithMessage(content: string) {
  const messages: DisplayMessage[] = [{ id: 'm1', role: 'ASSISTANT', content }];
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

    const img = document.querySelector('img');
    if (img) {
      expect(img.getAttribute('onerror')).toBeNull();
    }
    expect((window as unknown as { __pwned2?: boolean }).__pwned2).toBeUndefined();
  });

  it('strips a javascript: URL from a markdown link (real AST path, not raw HTML passthrough)', () => {
    renderWithMessage('[Hier klicken](javascript:window.__pwned3=true)');

    const link = screen.queryByText('Hier klicken');
    // Either rehype-sanitize drops the href entirely (the text survives as
    // a plain, non-clickable node) or the element itself is removed — both
    // are acceptable, but a real javascript: href surviving onto a real
    // <a> element is not.
    if (link && link.tagName === 'A') {
      const href = link.getAttribute('href');
      if (href !== null) {
        expect(href).not.toMatch(/^javascript:/i);
      }
    }
  });

  it('renders ordinary markdown (bold, list) as real elements', () => {
    renderWithMessage('**wichtig** und:\n\n- eins\n- zwei');

    expect(document.querySelector('strong')?.textContent).toBe('wichtig');
    expect(document.querySelectorAll('li')).toHaveLength(2);
  });
});
