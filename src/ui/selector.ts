import readline from 'node:readline';
import { getTheme } from '../theme.ts';
import { cursor, bold, dim } from './ansi.ts';

export interface SelectorItem<T = any> {
  title: string;
  subtitle?: string;
  value: T;
}

export function computeSelectorWindow(
  selectedIndex: number,
  totalItems: number,
  maxVisible: number
): { start: number; end: number } {
  if (totalItems <= 0) return { start: 0, end: 0 };
  const visible = Math.max(1, Math.min(totalItems, maxVisible));
  const half = Math.floor(visible / 2);
  let start = Math.max(0, selectedIndex - half);
  if (start + visible > totalItems) {
    start = Math.max(0, totalItems - visible);
  }
  return { start, end: start + visible };
}

export async function promptSelect<T>(
  message: string,
  items: SelectorItem<T>[]
): Promise<T | null> {
  if (items.length === 0) return null;

  const theme = getTheme();
  let selectedIndex = 0;
  let renderedLines = 0;
  const stdin = process.stdin;
  const stdout = process.stdout;

  const wasRaw = stdin.isRaw;
  readline.emitKeypressEvents(stdin);
  if (stdin.isTTY) {
    stdin.setRawMode(true);
  }
  stdin.resume();
  cursor.hide();

  const clearRendered = () => {
    if (renderedLines <= 0) return;
    cursor.up(renderedLines);
    for (let i = 0; i < renderedLines; i++) {
      cursor.clearLine();
      cursor.down(1);
    }
    cursor.up(renderedLines);
  };

  const render = () => {
    clearRendered();

    const maxVisible = Math.max(5, Math.min(12, (stdout.rows || 24) - 6));
    const { start, end } = computeSelectorWindow(selectedIndex, items.length, maxVisible);
    const out: string[] = [];

    const countBadge =
      items.length > maxVisible ? ` ${theme.muted(dim(`[${start + 1}-${end}/${items.length}]`))}` : '';
    out.push(`${theme.primary(theme.symbol)} ${bold(theme.heading(message))}${countBadge}`);

    for (let i = start; i < end; i++) {
      const item = items[i];
      const isSelected = i === selectedIndex;
      const pointer = isSelected ? theme.primary('❯ ') : '  ';
      const title = isSelected ? bold(theme.text(item.title)) : theme.muted(item.title);
      const subtitle = item.subtitle ? ` ${theme.muted(dim(`(${item.subtitle})`))}` : '';
      out.push(`${pointer}${title}${subtitle}`);
    }

    out.push(`${theme.muted(dim('  [↑/↓ to navigate, Enter to select, Esc to cancel]'))}`);
    stdout.write(out.join('\n') + '\n');
    renderedLines = out.length;
  };

  const cleanup = () => {
    clearRendered();
    cursor.show();
    if (stdin.isTTY) {
      stdin.setRawMode(wasRaw ?? false);
    }
  };

  render();

  return new Promise((resolve) => {
    const onKeypress = (_str: string, key: readline.Key) => {
      if (!key) return;

      if (key.name === 'up') {
        selectedIndex = (selectedIndex - 1 + items.length) % items.length;
        render();
      } else if (key.name === 'down') {
        selectedIndex = (selectedIndex + 1) % items.length;
        render();
      } else if (key.name === 'pageup') {
        selectedIndex = Math.max(0, selectedIndex - 8);
        render();
      } else if (key.name === 'pagedown') {
        selectedIndex = Math.min(items.length - 1, selectedIndex + 8);
        render();
      } else if (key.name === 'return') {
        cleanup();
        stdin.removeListener('keypress', onKeypress);
        resolve(items[selectedIndex].value);
      } else if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        cleanup();
        stdin.removeListener('keypress', onKeypress);
        resolve(null);
      }
    };

    stdin.on('keypress', onKeypress);
  });
}
