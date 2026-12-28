export type ToolPicture = { type: string; data: string };

export function toolPicture(type: unknown, data: unknown): ToolPicture | null {
  return typeof type === 'string' &&
    /^image\/(?:png|jpeg|gif|webp)$/.test(type) &&
    typeof data === 'string'
    ? { type, data }
    : null;
}

// A tool that looked at a picture (Read on an image, a screenshot an MCP tool took) answers with content blocks,
// which the service passes on as their JSON. The pictures are shown as pictures and the words stay text; any
// other output is left as it is.
export function toolPictures(output: string) {
  if (!output.startsWith('[') || !output.includes('"image"')) return null;
  let blocks: unknown;
  try {
    blocks = JSON.parse(output);
  } catch {
    return null;
  }
  if (!Array.isArray(blocks)) return null;
  const text: string[] = [];
  const pictures: ToolPicture[] = [];
  for (const block of blocks as {
    type?: unknown;
    text?: unknown;
    source?: { type?: unknown; media_type?: unknown; data?: unknown };
  }[]) {
    const source = block?.source;
    if (block?.type === 'text' && typeof block.text === 'string') text.push(block.text);
    else if (block?.type === 'image' && source?.type === 'base64') {
      const picture = toolPicture(source.media_type, source.data);
      if (!picture) return null;
      pictures.push(picture);
    } else return null;
  }
  return pictures.length ? { text: text.join('\n'), pictures } : null;
}
