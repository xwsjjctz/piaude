import { HStack, VStack, ScrollView, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";

// Keep 70 columns for the conversation, even when the sidebar is squeezed.
const minBody = 70;
const maxSide = 26;
const fits = (cols: number, rows: number) => cols >= minBody + 18 && rows >= 18;

// Pi 1.10 exposes the shared document as the first child, but only the
// fullscreen renderer has a layout root. Leave the entire input dock alone.
export function taskSide(tui: TUI, draw: (width: number, height: number) => string[]) {
  const host = tui as TUI & { getMountedRoots?(): readonly Component[] };
  const document = tui.children[0];
  const original = document?.render;
  let mounted: Component | undefined;
  let detach: (() => void) | undefined;
  let disposed = false;
  const side = {
    invalidate() {},
    render(w: number) {
      return draw(w, tui.terminal.rows);
    },
  };
  // Prompt Jump owns the outer VStack. Adapt only the primary scroll slot
  // so its strip, navigation observers and Pi's dock keep their identities.
  const node = Symbol.for("@earendil-works/pi-tui/layout-node");
  type Stack = VStack & { [node]?: () => { entries: readonly { component: Component }[] } };
  function attach(parent: Stack): boolean {
    for (const child of parent.children) {
      if (child instanceof VStack && attach(child)) return true;
      if (!(child instanceof ScrollView) || !child.primary) continue;
      const native = parent[node];
      if (!native || !native.call(parent).entries.some((e) => e.component === child)) continue;
      const split = new HStack([
        { component: child, basis: minBody, grow: 1, shrink: 0 },
        { component: side, basis: maxSide, shrink: 1, visible: (v) => fits(v.width, v.height) },
      ]);
      const descriptor = Object.getOwnPropertyDescriptor(parent, node);
      const layout = () => {
        const base = native.call(parent);
        if (!fits(tui.terminal.columns, tui.terminal.rows)) return base;
        return { ...base, entries: base.entries.map((e) => e.component === child ? { ...e, component: split } : e) };
      };
      parent[node] = layout;
      detach = () => {
        if (parent[node] !== layout) return;
        if (descriptor) Object.defineProperty(parent, node, descriptor);
        else delete parent[node];
      };
      return true;
    }
    return false;
  }
  function mount() {
    if (disposed) return;
    const root = tui.mode === "fullscreen" ? host.getMountedRoots?.()[0] : undefined;
    if (mounted === root) return;
    detach?.();
    detach = undefined;
    mounted = root;
    if (root instanceof VStack && attach(root)) tui.requestRender();
  }
  // Regular mode has native scrollback. Only decorate the tail; don't stamp
  // a copy of the task list on every page of the transcript.
  function render(this: Component, cols: number) {
    if (disposed || tui.mode !== "regular" || !fits(cols, tui.terminal.rows)) return original.call(this, cols);
    const width = Math.min(maxSide, cols - minBody);
    const left = cols - width;
    const source = original.call(this, left);
    const lines = source.slice();
    const right = draw(width, Math.min(source.length, tui.terminal.rows - 7));
    const start = Math.max(0, lines.length - right.length);
    right.forEach((row, i) => {
      lines[start + i] = truncateToWidth(lines[start + i] ?? "", left, "", true) + "\x1b[0m" + row;
    });
    return lines;
  }
  if (document && tui.mode === "regular") document.render = render;
  mount();
  return {
    invalidate() {},
    render() {
      // Pi can replace its renderer without recreating extension widgets.
      if (tui.mode === "regular" && document && document.render === original) document.render = render;
      if (tui.mode === "fullscreen" && host.getMountedRoots?.()[0] !== mounted) queueMicrotask(mount);
      return [];
    },
    dispose() {
      disposed = true;
      if (document?.render === render) document.render = original;
      detach?.();
    },
  };
}
