import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Component, OverlayHandle, TUI } from "@earendil-works/pi-tui";

// Only one preview owns keyboard focus. Permission dialogs take priority.
export function previews(pi: ExtensionAPI, blocked: () => boolean) {
  let tui: TUI | undefined, overlay: OverlayHandle | undefined, owner: string | undefined;
  function close() {
    const current = overlay;
    overlay = undefined;
    owner = undefined;
    current?.hide();
  }
  pi.on("session_tree", close);
  pi.on("session_shutdown", () => {
    close();
    tui = undefined;
  });
  return {
    close,
    blocked,
    mount(host: TUI) {
      close();
      tui = host;
    },
    toggle(id: string) {
      if (owner !== id) return false;
      close();
      return true;
    },
    open(
      id: string,
      layout: (cols: number, rows: number) => { narrow: boolean; width: number },
      build: (host: TUI, close: () => void) => Component,
    ) {
      if (!tui || blocked()) return;
      close();
      const host = tui;
      const size = () => layout(host.terminal.columns, host.terminal.rows);
      overlay = host.showOverlay(build(host, close), {
        get anchor() {
          return size().narrow ? ("center" as const) : ("right-center" as const);
        },
        get width() {
          return size().width;
        },
        margin: 1,
      });
      owner = id;
    },
  };
}
export type Previews = ReturnType<typeof previews>;
