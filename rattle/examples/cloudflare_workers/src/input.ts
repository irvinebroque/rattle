export async function readInput(request: Request, limit: number) {
  const length = Number(request.headers.get("Content-Length"));
  if (length > limit) return null;
  const buffer = new Uint8Array(limit);
  let used = 0;
  if (request.body) {
    for await (const chunk of request.body) {
      if (used + chunk.length > limit) return null;
      buffer.set(chunk, used);
      used += chunk.length;
    }
  }
  return buffer.subarray(0, used);
}
