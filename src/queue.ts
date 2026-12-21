import type { CustomEditor, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Keep Pi in charge of paste expansion, history, delivery and the pending-message list.
export function queueAction(
  key: "tab" | "alt+up",
  ctx: Pick<ExtensionContext, "isIdle" | "hasPendingMessages">,
  editor: Pick<CustomEditor, "getText" | "isShowingAutocomplete">,
) {
  if (editor.isShowingAutocomplete()) return;
  if (key === "alt+up") return !ctx.isIdle() || ctx.hasPendingMessages() ? "app.message.dequeue" : undefined;
  if (ctx.isIdle()) return;
  const text = editor.getText().trimStart();
  if (text && !text.startsWith("/") && !text.startsWith("!")) return "app.message.followUp";
}
