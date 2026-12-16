export async function readSmallResponse(body: ReadableStream<Uint8Array> | null, limit: number) {
  // The edge can stream or decompress this response without Content-Length.
  // Bound the bytes we actually read.
  const reader = body?.getReader();
  if (!reader) return;
  const buffer = new Uint8Array(limit);
  let size = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (chunk.value.byteLength > buffer.length - size) {
      void reader.cancel().catch(() => undefined);
      return;
    }
    buffer.set(chunk.value, size);
    size += chunk.value.byteLength;
  }
  return new TextDecoder().decode(buffer.subarray(0, size));
}
