// A model's answer, with the little Markdown models use: paragraphs, bullet
// and numbered lists, headings, **bold** and `code`. Built as React elements,
// never as HTML, so whatever the answer quotes reaches the page as text.
import { Fragment, type ReactNode } from 'react';

const INLINE = /(\*\*[^*\n]+?\*\*|`[^`\n]+`)/g;

function inline(text: string): ReactNode[] {
  return text.split(INLINE).map((piece, i) => {
    if (piece.startsWith('**') && piece.endsWith('**') && piece.length > 4) {
      return <strong key={i}>{piece.slice(2, -2)}</strong>;
    }
    if (piece.startsWith('`') && piece.endsWith('`') && piece.length > 2) {
      return (
        <code key={i} className="bg-panel-2 rounded px-1 font-mono text-[12px]">
          {piece.slice(1, -1)}
        </code>
      );
    }
    return <Fragment key={i}>{piece}</Fragment>;
  });
}

type Block =
  | { kind: 'p'; lines: string[] }
  | { kind: 'h'; text: string }
  | { kind: 'ul' | 'ol'; items: string[] };

const BULLET = /^\s*[-*]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const HEADING = /^#{1,6}\s+(.*)$/;

function blocks(text: string): Block[] {
  const out: Block[] = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const last = out[out.length - 1];
    if (line.trim() === '') {
      out.push({ kind: 'p', lines: [] });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    const heading = HEADING.exec(line);
    if (bullet || numbered) {
      const kind = bullet ? 'ul' : 'ol';
      const item = (bullet ?? numbered)![1]!;
      if (last && last.kind === kind) last.items.push(item);
      else out.push({ kind, items: [item] });
    } else if (heading) {
      out.push({ kind: 'h', text: heading[1]! });
    } else if (last && last.kind === 'p') {
      last.lines.push(line);
    } else {
      out.push({ kind: 'p', lines: [line] });
    }
  }
  return out.filter((b) => b.kind !== 'p' || b.lines.length > 0);
}

export function AnswerText({ text }: { text: string }) {
  return (
    <div className="flex flex-col gap-2 leading-relaxed">
      {blocks(text).map((block, i) => {
        if (block.kind === 'h') {
          return (
            <p key={i} className="m-0 font-semibold">
              {inline(block.text)}
            </p>
          );
        }
        if (block.kind === 'p') {
          return (
            <p key={i} className="m-0">
              {block.lines.map((line, j) => (
                <Fragment key={j}>
                  {j > 0 && <br />}
                  {inline(line)}
                </Fragment>
              ))}
            </p>
          );
        }
        const List = block.kind;
        return (
          <List key={i} className={`m-0 pl-5 ${List === 'ul' ? 'list-disc' : 'list-decimal'}`}>
            {block.items.map((item, j) => (
              <li key={j}>{inline(item)}</li>
            ))}
          </List>
        );
      })}
    </div>
  );
}
