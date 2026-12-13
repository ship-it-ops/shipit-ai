import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AnswerText } from './answer-text';

describe('AnswerText', () => {
  it('renders paragraphs, bold and inline code', () => {
    const { container } = render(
      <AnswerText text={'The **payments** team owns `checkout`.\n\nAsk again later.'} />,
    );
    expect(container.querySelectorAll('p')).toHaveLength(2);
    expect(screen.getByText('payments').tagName).toBe('STRONG');
    expect(screen.getByText('checkout').tagName).toBe('CODE');
  });

  it('renders a bullet list', () => {
    render(<AnswerText text={'Pipelines:\n- **CI** (`ci`)\n- CodeQL'} />);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('CI (ci)');
  });

  // Answers quote catalog data written by anyone with repo access; it must
  // reach the page as text, never as markup.
  it('shows HTML in an answer as text', () => {
    const { container } = render(<AnswerText text={'<img src=x onerror="alert(1)"> **hi**'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container).toHaveTextContent('<img src=x onerror="alert(1)"> hi');
  });

  it('leaves an unclosed marker as it is', () => {
    render(<AnswerText text={'2 ** 3 and a stray ` tick'} />);
    expect(screen.getByText('2 ** 3 and a stray ` tick')).toBeInTheDocument();
  });
});
