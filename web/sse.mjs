/**
 * sse.mjs — Server-Sent Events. A per-connection channel wrapper plus a simple pub/sub hub for
 * fan-out (multiple browser tabs watching the same run log or the global event feed).
 */

const HEARTBEAT_MS = 25_000;

export function openSseChannel(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(':ok\n\n');

  const heartbeat = setInterval(() => res.write(':hb\n\n'), HEARTBEAT_MS);

  function send(event, data) {
    if (res.writableEnded) return;
    if (event) res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  function close() {
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  }

  return { send, close };
}

/** A named topic hub — publish(topic, event, data) reaches every subscriber currently on that
 *  topic (e.g. a runId). Subscribers are pruned automatically when their connection closes. */
export class SseHub {
  constructor({ historyLimit = 1000, lingerMs = 10 * 60_000 } = {}) {
    this.subscribers = new Map(); // topic -> Set<channel>
    // Replay buffers for RUNS (begin/end). Without one, an event published before the page's
    // stream connected was gone: a failed auto-fix published `failed` to nobody and the page waited
    // forever. Only topics opened with begin() are recorded; plain topics behave as before.
    this.runs = new Map(); // topic -> { events: [{event, data}], endedAt: number|null }
    this.historyLimit = historyLimit;
    this.lingerMs = lingerMs;
  }

  /** Start recording `topic` as a run, dropping whatever the previous run on it left behind. */
  begin(topic) {
    this.runs.set(topic, { events: [], endedAt: null });
  }

  /** Mark the run finished. Its events stay replayable for `lingerMs`, so a page that connects late
   *  still gets the outcome; after that a fresh page is not shown a stale result. */
  end(topic) {
    const run = this.runs.get(topic);
    if (run) run.endedAt = Date.now();
  }

  /** Is a run on `topic` in progress right now? */
  isRunning(topic) {
    const run = this.runs.get(topic);
    return Boolean(run && run.endedAt == null);
  }

  record(topic, event, data) {
    const run = this.runs.get(topic);
    if (!run) return;
    const last = run.events[run.events.length - 1];
    // Streamed text arrives a few characters at a time. Coalesced in the buffer, so a replay is a
    // handful of events rather than thousands, and the buffer limit is spent on distinct steps.
    if (event === 'progress' && last?.event === 'progress' && data?.kind && data.kind === last.data?.kind
      && (data.kind === 'text' || data.kind === 'thinking')) {
      last.data = { ...last.data, text: last.data.text + data.text };
      return;
    }
    run.events.push({ event, data });
    // Keep the first event (it carries the start time and the limit) and the most recent ones.
    if (run.events.length > this.historyLimit) run.events.splice(1, run.events.length - this.historyLimit);
  }

  subscribe(topic, req, res, { replay = false } = {}) {
    const channel = openSseChannel(res);
    if (replay) {
      const run = this.runs.get(topic);
      if (run && (run.endedAt == null || Date.now() - run.endedAt < this.lingerMs)) {
        // Marked, so a page can tell history from news: acting on a replayed `done` (e.g. reloading)
        // would remount the page, replay it again, and loop.
        for (const { event, data } of run.events) {
          channel.send(event, data && typeof data === 'object' ? { ...data, replayed: true } : data);
        }
      }
    }
    if (!this.subscribers.has(topic)) this.subscribers.set(topic, new Set());
    this.subscribers.get(topic).add(channel);

    req.on('close', () => {
      channel.close();
      this.subscribers.get(topic)?.delete(channel);
      if (this.subscribers.get(topic)?.size === 0) this.subscribers.delete(topic);
    });

    return channel;
  }

  publish(topic, event, data) {
    this.record(topic, event, data);
    for (const channel of this.subscribers.get(topic) || []) channel.send(event, data);
  }

  subscriberCount(topic) {
    return this.subscribers.get(topic)?.size || 0;
  }
}
