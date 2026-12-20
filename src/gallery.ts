export type Picture = { type: "image"; data: string; mimeType: string };
export function pictures(content: unknown): Picture[] {
  if (!Array.isArray(content)) return [];
  return content.filter(
    (p): p is Picture =>
      p?.type === "image" && typeof p.data === "string" && !!p.data && typeof p.mimeType === "string",
  );
}

export function panelSize(cols: number, rows: number) {
  const narrow = cols < 84;
  const width = Math.max(
    1,
    Math.min(cols - 2, narrow ? 60 : Math.max(36, Math.min(64, Math.floor(cols * 0.37)))),
  );
  const height = Math.max(1, Math.min(rows - 2, Math.floor(rows * 0.68), 32));
  return { width, height, narrow };
}

export function changeIndex(at: number, delta: number, count: number) {
  return count ? (at + (delta % count) + count) % count : 0;
}

export function validSource(p: Picture) {
  // Only hand encoded data to the terminal. Disallow control characters and file references.
  return /^image\/(?:png|jpe?g|webp|gif|bmp)$/i.test(p.mimeType) && !!p.data && !/[^A-Za-z0-9+/=]/.test(p.data);
}
