const TRUNCATION_NOTICE = "\n[Output truncated]\n";
const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length;) {
    let end = Math.min(index + 4096, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    bytes += encoder.encode(text.slice(index, end)).byteLength;
    index = end;
  }
  return bytes;
}

function codePointBytes(point: number): number {
  if (point <= 0x7f) return 1;
  if (point <= 0x7ff) return 2;
  return point <= 0xffff ? 3 : 4;
}

function nextCodePoint(text: string, index: number): [index: number, bytes: number] {
  const point = text.codePointAt(index)!;
  return [index + (point > 0xffff ? 2 : 1), codePointBytes(point)];
}

function head(text: string, capacity: number): string {
  let index = 0;
  while (index < text.length) {
    const [next, bytes] = nextCodePoint(text, index);
    if (bytes > capacity) break;
    capacity -= bytes;
    index = next;
  }
  return text.slice(0, index);
}

function tail(text: string, capacity: number): [text: string, bytes: number] {
  let index = text.length;
  let total = 0;
  while (index > 0) {
    let previous = index - 1;
    const low = text.charCodeAt(previous);
    const high = text.charCodeAt(previous - 1);
    if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) previous--;
    const bytes = codePointBytes(text.codePointAt(previous)!);
    if (total + bytes > capacity) break;
    total += bytes;
    index = previous;
  }
  return [text.slice(index), total];
}

export function truncateText(text: string, capacity: number): string {
  if (text.length <= capacity && utf8ByteLength(text) <= capacity) return text;
  if (capacity <= TRUNCATION_NOTICE.length) return head(TRUNCATION_NOTICE.trim(), capacity);
  const headBytes = Math.floor((capacity - TRUNCATION_NOTICE.length) / 2);
  return head(text, headBytes) + TRUNCATION_NOTICE
    + tail(text, capacity - TRUNCATION_NOTICE.length - headBytes)[0];
}

/** Retains an initial prefix and a rolling suffix within the UTF-8 byte budget. */
export class BoundedText {
  private initial = "";
  private headText?: string;
  private tailText = "";
  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  append(text: string): void {
    if (!text) return;
    const bytes = utf8ByteLength(text);
    if (this.headText === undefined && this.bytes + bytes <= this.maxBytes) {
      this.initial += text;
      this.bytes += bytes;
      return;
    }
    const available = Math.max(0, this.maxBytes - TRUNCATION_NOTICE.length);
    const headBytes = Math.floor(available / 2);
    const tailBytes = available - headBytes;
    if (this.headText === undefined) {
      const combined = this.initial + text;
      this.headText = head(combined, headBytes);
      [this.tailText, this.bytes] = tail(combined, tailBytes);
      this.initial = "";
    } else if (bytes >= tailBytes) {
      [this.tailText, this.bytes] = tail(text, tailBytes);
    } else {
      let offset = 0;
      while (this.bytes + bytes > tailBytes) {
        const [next, removed] = nextCodePoint(this.tailText, offset);
        offset = next;
        this.bytes -= removed;
      }
      this.tailText = this.tailText.slice(offset) + text;
      this.bytes += bytes;
    }
  }

  toString(): string {
    if (this.headText === undefined) return this.initial;
    return this.headText + head(TRUNCATION_NOTICE, this.maxBytes) + this.tailText;
  }
}
