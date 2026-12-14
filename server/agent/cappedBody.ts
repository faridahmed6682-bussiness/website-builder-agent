// Memory-fix round (research R3–R7, 2026-12-10): streaming capped
// response-body reads.
//
// Several model-tool / router / client paths used to call `await
// res.text()` (or `arrayBuffer()`) and slice AFTERWARDS — a
// multi-hundred-MB response was buffered whole before any cap could
// bite, against a ~250 MB V8 heap on Render. These helpers enforce the
// byte ceiling WHILE streaming: the reader is cancelled the moment the
// cap is crossed, so at most `capBytes` (+ one in-flight chunk, which is
// dropped, not kept) is ever held.
//
// Two flavours: `readCappedBodyText` returns the head of the body plus a
// `truncated` flag (for paths whose existing post-hoc slice already
// bounds what the model sees — webFetch, reference scrape), and
// `readCappedBodyTextOrThrow` throws on cap (for JSON completion bodies
// — a truncated JSON is unparseable anyway, so failing honestly beats
// returning corrupt JSON).
//
// No repo imports: every server module (agent + router) can import this
// without a cycle.

export interface CappedBodyText {
  text: string;
  truncated: boolean;
}

/** Stream `res` to text, keeping at most `capBytes` bytes. Stops reading
 * (cancels the reader) as soon as the cap is crossed. Falls back to
 * `res.text()` only when the response has no readable body (mocks /
 * non-streaming fetch impls), then slices to the cap. */
export async function readCappedBodyText(res: Response, capBytes: number): Promise<CappedBodyText> {
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    const buf = Buffer.from(text, 'utf-8');
    if (buf.length <= capBytes) return { text, truncated: false };
    return { text: buf.subarray(0, capBytes).toString('utf-8'), truncated: true };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > capBytes) {
      await reader.cancel().catch(() => {});
      return { text: Buffer.concat(chunks).toString('utf-8'), truncated: true };
    }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString('utf-8'), truncated: false };
}

/** Throwing twin of `readCappedBodyText`: returns the full body text
 * when it fits the cap, otherwise throws `${label} exceeds the ${N} MB
 * size cap` (same message shape as geminiService's preview-page
 * `readCappedText`, which delegates here). */
export async function readCappedBodyTextOrThrow(res: Response, capBytes: number, label: string): Promise<string> {
  const { text, truncated } = await readCappedBodyText(res, capBytes);
  if (truncated) {
    throw new Error(`${label} exceeds the ${String(Math.round(capBytes / 1024 / 1024))} MB size cap`);
  }
  return text;
}

/** Cancel (never drain) an error/ignored body so a hostile provider
 * cannot force buffering it (A14-H1). */
export async function cancelResponseBody(res: Response): Promise<void> {
  try { await res.body?.cancel(); } catch { /* already closed */ }
}

/** Capped JSON read: 1 MiB default, null on parse/cap failure. */
export async function readCappedJson(res: Response, capBytes = 1024 * 1024): Promise<unknown> {
  try {
    const text = await readCappedBodyTextOrThrow(res, capBytes, 'Response body');
    return JSON.parse(text) as unknown;
  } catch { return null; }
}

/** Streaming byte cap for binary bodies (images). Throws past cap. */
export async function readCappedBytes(res: Response, capBytes: number, label = 'Response body'): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > capBytes) throw new Error(`${label} exceeds size cap`);
    return buf;
  }
  const chunks: Uint8Array[] = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > capBytes) { await reader.cancel().catch(() => {}); throw new Error(`${label} exceeds size cap`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
