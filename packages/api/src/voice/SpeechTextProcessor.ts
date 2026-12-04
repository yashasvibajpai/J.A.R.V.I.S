/**
 * SpeechTextProcessor.ts — Streaming LLM-to-TTS filter and sentence chunker.
 *
 * Transforms raw streamed LLM tokens into clean, LuxTTS-sized spoken chunks:
 *   1. Drops <think>...</think> reasoning blocks (even across chunk boundaries).
 *   2. Drops fenced blocks (```...```) — skipping both code snippets and JARVIS
 *      tool payloads (pdf_create, file_write, ask_question).
 *   3. Strips Markdown syntax, bare URLs, and formatting noise.
 *   4. Flushes chunks at natural sentence/clause boundaries tuned for LuxTTS:
 *      fast first chunk (~35+ chars) for low TTFA, steady 45–200 char chunks
 *      thereafter to prevent long-context degradation on M2 16 GB.
 */

export interface SpeechChunkerOptions {
  /** Minimum characters before emitting the very first spoken chunk (TTFA). */
  firstChunkMinChars?: number;
  /** Minimum characters before emitting subsequent spoken chunks. */
  minChunkChars?: number;
  /** Target maximum characters before looking for a clause boundary (, ; : —). */
  targetMaxChars?: number;
  /** Hard maximum characters before splitting at the nearest word boundary. */
  hardMaxChars?: number;
}

const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc',
  'eg', 'ie', 'e.g', 'i.e', 'fig', 'no', 'vol', 'approx', 'est',
]);

/**
 * Strips inline Markdown, URLs, and list markers from a completed spoken segment.
 */
export function sanitizeForSpeech(raw: string): string {
  if (!raw) return '';

  let text = raw
    // Convert markdown links [label](url) -> label
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:|file:\/\/)[^)]+\)/gi, '$1')
    // Remove bare URLs
    .replace(/https?:\/\/[^\s)>]+/gi, '')
    // Unwrap inline code backticks
    .replace(/`([^`]+)`/g, '$1')
    // Strip bold / strikethrough / italic markers
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s.,!?;:)]|$)/g, '$1$2')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s.,!?;:)]|$)/g, '$1$2')
    // Strip markdown heading markers, blockquotes, and list prefixes per line
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '')
    .replace(/^[ \t]*[-*•+][ \t]+/gm, '')
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, '')
    // Remove horizontal rules
    .replace(/^[ \t]*([-*_]){3,}[ \t]*$/gm, '')
    // Collapse whitespace
    .replace(/[ \t]*\n+[ \t]*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Ensure there is alphanumeric content worth speaking
  if (!/[a-zA-Z0-9]/.test(text)) {
    return '';
  }

  return text;
}

export class SpeechTextProcessor {
  private readonly firstChunkMinChars: number;
  private readonly minChunkChars: number;
  private readonly targetMaxChars: number;
  private readonly hardMaxChars: number;

  // Streaming tag/fence state
  private rawTail = '';
  private inThink = false;
  private inFence = false;
  private spokenBuffer = '';
  private emittedCount = 0;

  constructor(options: SpeechChunkerOptions = {}) {
    this.firstChunkMinChars = options.firstChunkMinChars ?? 35;
    this.minChunkChars = options.minChunkChars ?? 45;
    this.targetMaxChars = options.targetMaxChars ?? 180;
    this.hardMaxChars = options.hardMaxChars ?? 260;
  }

  /**
   * Push a raw LLM token chunk and return zero or more ready-to-synthesize
   * spoken text chunks.
   */
  push(chunk: string): string[] {
    if (!chunk) return [];
    this.consumeRaw(chunk, false);
    return this.extractReadyChunks(false);
  }

  /**
   * Flush any remaining buffered text at the end of the LLM stream.
   */
  flush(): string[] {
    this.consumeRaw('', true);
    const ready = this.extractReadyChunks(true);
    const remaining = sanitizeForSpeech(this.spokenBuffer);
    this.spokenBuffer = '';
    if (remaining) {
      ready.push(remaining);
      this.emittedCount++;
    }
    return ready;
  }

  reset(): void {
    this.rawTail = '';
    this.inThink = false;
    this.inFence = false;
    this.spokenBuffer = '';
    this.emittedCount = 0;
  }

  private consumeRaw(chunk: string, isFinal: boolean): void {
    let input = this.rawTail + chunk;
    this.rawTail = '';

    while (input.length > 0) {
      if (this.inThink) {
        const closeIdx = input.indexOf('</think>');
        if (closeIdx !== -1) {
          this.inThink = false;
          input = input.slice(closeIdx + 8);
          continue;
        }
        // Retain potential partial '</think>' suffix at chunk end
        if (!isFinal) {
          const hold = this.partialSuffixLength(input, '</think>');
          if (hold > 0) {
            this.rawTail = input.slice(-hold);
          }
        }
        return;
      }

      if (this.inFence) {
        const closeIdx = input.indexOf('```');
        if (closeIdx !== -1) {
          this.inFence = false;
          this.appendSpoken(' ');
          input = input.slice(closeIdx + 3);
          continue;
        }
        if (!isFinal) {
          const hold = this.partialSuffixLength(input, '```');
          if (hold > 0) {
            this.rawTail = input.slice(-hold);
          }
        }
        return;
      }

      const thinkIdx = input.indexOf('<think>');
      const fenceIdx = input.indexOf('```');

      let nextIdx = -1;
      let nextType: 'think' | 'fence' | null = null;

      if (thinkIdx !== -1 && (fenceIdx === -1 || thinkIdx < fenceIdx)) {
        nextIdx = thinkIdx;
        nextType = 'think';
      } else if (fenceIdx !== -1) {
        nextIdx = fenceIdx;
        nextType = 'fence';
      }

      if (nextType === 'think') {
        this.appendSpoken(input.slice(0, nextIdx));
        this.inThink = true;
        input = input.slice(nextIdx + 7);
        continue;
      }

      if (nextType === 'fence') {
        this.appendSpoken(input.slice(0, nextIdx));
        this.inFence = true;
        input = input.slice(nextIdx + 3);
        continue;
      }

      // Neither full tag found: keep potential partial '<think>' or '```' prefix
      if (!isFinal) {
        const holdThink = this.partialSuffixLength(input, '<think>');
        const holdFence = this.partialSuffixLength(input, '```');
        const hold = Math.max(holdThink, holdFence);
        if (hold > 0) {
          this.appendSpoken(input.slice(0, input.length - hold));
          this.rawTail = input.slice(-hold);
          return;
        }
      }

      this.appendSpoken(input);
      return;
    }
  }

  private partialSuffixLength(text: string, marker: string): number {
    const maxCheck = Math.min(text.length, marker.length - 1);
    for (let len = maxCheck; len >= 1; len--) {
      if (text.endsWith(marker.slice(0, len))) {
        return len;
      }
    }
    return 0;
  }

  private appendSpoken(text: string): void {
    if (!text) return;
    this.spokenBuffer += text;
  }

  private extractReadyChunks(isFinal: boolean): string[] {
    const out: string[] = [];

    while (this.spokenBuffer.length > 0) {
      const minChars = this.emittedCount === 0 ? this.firstChunkMinChars : this.minChunkChars;
      const splitIdx = this.findSplitIndex(this.spokenBuffer, minChars, isFinal);
      if (splitIdx === -1) break;

      const head = this.spokenBuffer.slice(0, splitIdx);
      const tail = this.spokenBuffer.slice(splitIdx);
      const clean = sanitizeForSpeech(head);

      // Don't emit tiny cleaned fragments mid-stream (e.g. a lone markdown heading)
      if (!isFinal && clean.length < minChars && tail.trim().length > 0) {
        // Only hold if the raw slice wasn't already past hardMaxChars
        if (head.length < this.hardMaxChars) {
          break;
        }
      }

      this.spokenBuffer = tail.replace(/^[ \t]+/, '');
      if (clean) {
        out.push(clean);
        this.emittedCount++;
      }
    }

    return out;
  }

  private findSplitIndex(buf: string, minChars: number, isFinal: boolean): number {
    // 1. Check for sentence boundaries (. ? ! or paragraph newline)
    // Require at least 1 trailing char (whitespace/newline) unless isFinal, so
    // decimals (3.14) and filenames (file.ts) aren't split prematurely.
    for (let i = 0; i < buf.length; i++) {
      const ch = buf[i];
      if (ch === '\n') {
        const candidate = sanitizeForSpeech(buf.slice(0, i + 1));
        if (candidate.length >= minChars && (i + 1 < buf.length || isFinal)) {
          // Only break on double newline or after sentence-ending punctuation
          const prevChar = buf.slice(0, i).trimEnd().slice(-1);
          const nextChar = buf[i + 1];
          if (nextChar === '\n' || '.?!:'.includes(prevChar)) {
            return i + 1;
          }
        }
        continue;
      }

      if (ch === '.' || ch === '!' || ch === '?') {
        const nextChar = buf[i + 1];
        if (!nextChar && !isFinal) continue;
        if (nextChar && !/[\s"')\]\n]/.test(nextChar)) continue;

        // Guard abbreviations and numbered list markers on '.'
        if (ch === '.' && this.isNonSentencePeriod(buf, i)) {
          continue;
        }

        // Advance past closing quotes/parens if present
        let end = i + 1;
        while (end < buf.length && /["')\]]/.test(buf[end])) {
          end++;
        }

        const candidate = sanitizeForSpeech(buf.slice(0, end));
        if (candidate.length >= minChars) {
          return end;
        }
      }
    }

    // 2. If buffer exceeds targetMaxChars without a sentence end, split at a clause boundary
    const sanitizedLen = sanitizeForSpeech(buf).length;
    if (sanitizedLen >= this.targetMaxChars) {
      let bestClause = -1;
      for (let i = Math.min(buf.length - 1, this.hardMaxChars); i >= minChars; i--) {
        const ch = buf[i];
        const next = buf[i + 1];
        if ((ch === ',' || ch === ';' || ch === ':' || ch === '—') && (!next || /\s/.test(next))) {
          if (sanitizeForSpeech(buf.slice(0, i + 1)).length >= minChars) {
            bestClause = i + 1;
            break;
          }
        }
      }
      if (bestClause !== -1) return bestClause;
    }

    // 3. Hard cap fallback on nearest whitespace
    if (sanitizedLen >= this.hardMaxChars) {
      const limit = Math.min(buf.length - 1, this.hardMaxChars);
      for (let i = limit; i >= minChars; i--) {
        if (/\s/.test(buf[i])) {
          return i + 1;
        }
      }
      return limit;
    }

    return -1;
  }

  private isNonSentencePeriod(buf: string, dotIdx: number): boolean {
    const before = buf.slice(0, dotIdx);
    // Decimal number like 3.14 (handled by nextChar check too) or trailing "1."
    if (/(?:^|[\s(])\d+$/.test(before)) {
      return true;
    }
    const wordMatch = before.match(/([A-Za-z.]+)$/);
    if (wordMatch) {
      const token = wordMatch[1].toLowerCase().replace(/^\.+/, '');
      if (ABBREVIATIONS.has(token)) return true;
      // Single-letter initials like "J. A. R. V. I. S."
      if (/^[a-z]$/.test(token)) return true;
    }
    return false;
  }
}
