/** What another service answered. Throws a RangeError when it is larger than any answer we expect, before it fills the memory. */
export async function readBytes(res: Response, max: number): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of (res.body ?? []) as AsyncIterable<Uint8Array>) {
    size += part.byteLength;
    if (size > max) throw new RangeError('The answer is too large');
    parts.push(part);
  }
  return Buffer.concat(parts);
}
export const readText = async (res: Response, max = 5_000_000): Promise<string> => new TextDecoder().decode(await readBytes(res, max));
