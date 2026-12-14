import { StringDecoder } from 'node:string_decoder';
import { AUTOMATION_OUTPUT_MAX_BYTES } from '../core/system-config.js';
import type { ModelEngine } from './models.js';

// Vendor stdout is JSONL. The final message can arrive long after the retained
// log fills up. Bound a single event independently, allowing for JSON escaping.
const MAX_EVENT_BYTES = 2 * AUTOMATION_OUTPUT_MAX_BYTES;

export class AgentAnswer {
  private decoder = new StringDecoder('utf8');
  private pending = '';
  private bytes = 0;
  private answer = '';
  private error?: string;

  constructor(private engine: ModelEngine) {}

  write(chunk: Buffer): void {
    const lines = this.decoder.write(chunk).split('\n');
    for (const [index, part] of lines.entries()) {
      this.bytes += Buffer.byteLength(part);
      if (this.bytes <= MAX_EVENT_BYTES) this.pending += part;
      if (index < lines.length - 1) this.endLine();
    }
  }

  private endLine(): void {
    const line = this.pending;
    const oversized = this.bytes > MAX_EVENT_BYTES;
    this.pending = '';
    this.bytes = 0;
    if (!oversized && !line.trim()) return;
    // If an event is unreadable it could supersede a previous answer. A later
    // complete answer recovers capture without exposing a stale message.
    let event;
    try { if (!oversized) event = JSON.parse(line); }
    catch { /* reported below without including raw output */ }
    if (!event) {
      this.error = oversized ? 'Agent output event exceeded the capture limit.' : 'Invalid agent output event.';
      return;
    }
    if (this.engine === 'codex') {
      if (event.type !== 'item.completed' || event.item?.type !== 'agent_message') return;
      // Older Codex releases omit phase. Keep the last such message.
      if (event.item.phase != null && event.item.phase !== 'final_answer') return;
      this.answer = event.item.text;
    } else {
      if (event.type !== 'result') return;
      this.answer = event.subtype === 'success' && !event.is_error ? event.result : '';
    }
    this.error = typeof this.answer === 'string' ? undefined : 'Invalid agent answer.';
  }

  finish(): {text: string; truncated: boolean} {
    this.pending += this.decoder.end();
    this.endLine();
    if (this.error) throw new Error(this.error);
    if (Buffer.byteLength(this.answer) <= AUTOMATION_OUTPUT_MAX_BYTES) return {text: this.answer, truncated: false};
    // Decoder.write leaves any incomplete final character buffered.
    const text = new StringDecoder('utf8').write(Buffer.from(this.answer).subarray(0, AUTOMATION_OUTPUT_MAX_BYTES));
    return {text, truncated: true};
  }
}
