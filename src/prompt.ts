// Pi's Markdown transformer runs before layout and cannot remove the two
// background-only rows. Keep the original component and Markdown renderer so
// syntax highlighting, links and prompt navigation keep working.
const start = "\x1b]133;A\x07";
const end = "\x1b]133;B\x07\x1b]133;C\x07";

export function promptRows(lines: readonly string[], pointer: string): readonly string[] {
  const last = lines.length - 1;
  if (last < 2 || !lines[0].startsWith(start) || !lines[last].startsWith(end)) return lines;
  // Only trim Pi's matching top and bottom padding, not blank lines in the prompt.
  const padding = lines[0].slice(start.length);
  if (padding !== lines[last].slice(end.length) || !/^(?:\x1b\[[\d;]*m)* *(?:\x1b\[[\d;]*m)*$/.test(padding))
    return lines;

  const rows = lines.slice(1, last).map((line, i) => {
    // Insert inside the native background after the left margin. Don't prefix
    // Markdown itself: it could start with a list, heading or fenced code.
    const gutter = i === 0 ? pointer + " " : "  ";
    return line.replace(/^(?:\x1b\[[\d;]*m)* ?/, (margin) => margin + gutter);
  });
  rows[0] = start + rows[0];
  rows[rows.length - 1] += end;
  return rows;
}

type Renderer = { render(width: number): readonly string[] };

/** Pi 1.10 has no user-message renderer registration. Adapt only that component
 * for the TUI session, and restore it before a reload or session switch. */
export function compactPrompts(host: Renderer, pointer: () => string) {
  const original = host.render;
  const cache = new WeakMap<readonly string[], readonly string[]>();
  function render(this: Renderer, width: number) {
    if (width < 6) return original.call(this, width);
    const source = original.call(this, width - 2);
    const cached = cache.get(source);
    if (cached) return cached;
    const rows = promptRows(source, pointer());
    cache.set(source, rows);
    return rows;
  }
  host.render = render;
  return () => {
    if (host.render === render) host.render = original;
  };
}
