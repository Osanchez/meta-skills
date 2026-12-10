/**
 * cli-run.mjs — run an agent CLI WITHOUT blocking the hub, and hand its output over line by line.
 *
 * Both authoring providers used execFileSync/spawnSync. A synchronous child blocks the whole Node
 * event loop for the length of the call, so the web server served nothing — not even the SSE
 * connection a page opens to watch the run. Measured on a real auto-fix: the page's stream
 * connected only after the 19.5 s call had finished and failed, the `failed` event had already gone
 * out to nobody, and the button said "Working its magic…" forever.
 *
 * Same bounds as before: a wall-clock timeout (SIGTERM, then SIGKILL) and an output cap. A timed-out
 * or over-cap run REJECTS; it never resolves with a truncated stdout that a caller could parse.
 */

import { spawn } from 'node:child_process';

export class CliRunError extends Error {
  constructor(message, { code, stderr = '', status = null, timedOut = false } = {}) {
    super(message);
    this.code = code;
    this.stderr = stderr;
    this.status = status;
    this.timedOut = timedOut;
  }
}

/** Split a growing buffer into complete lines; returns [lines, remainder]. `\r` counts as a line
 *  end too, because CLIs redraw progress with it and a spinner frame is not part of the next line. */
function takeLines(buf) {
  const parts = buf.split(/\r\n|\n|\r/);
  const rest = parts.pop();
  return [parts, rest];
}

/**
 * @param {string} bin
 * @param {string[]} args
 * @param {{ timeoutMs?: number, maxBytes?: number, onStdoutLine?: (line: string) => void,
 *           onStderrLine?: (line: string) => void, killGraceMs?: number }} opts
 * @returns {Promise<{ stdout: string, stderr: string, status: number }>}
 */
export function runCli(bin, args, {
  timeoutMs = 120_000, maxBytes = 64 * 1024 * 1024, onStdoutLine, onStderrLine, killGraceMs = 3000,
} = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(new CliRunError(err.message, { code: err.code }));
      return;
    }

    let stdout = '';
    let stderr = '';
    let outRest = '';
    let errRest = '';
    let bytes = 0;
    let settled = false;
    let timedOut = false;
    let overCap = false;

    const finish = (fn) => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
    const kill = () => {
      child.kill('SIGTERM');
      setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, killGraceMs).unref();
    };

    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);

    const feed = (chunk, which) => {
      bytes += chunk.length;
      if (bytes > maxBytes) { overCap = true; kill(); return; }
      const text = chunk.toString('utf8');
      if (which === 'out') {
        stdout += text;
        if (onStdoutLine) {
          const [lines, rest] = takeLines(outRest + text);
          outRest = rest;
          for (const l of lines) onStdoutLine(l);
        }
      } else {
        stderr += text;
        if (onStderrLine) {
          const [lines, rest] = takeLines(errRest + text);
          errRest = rest;
          for (const l of lines) onStderrLine(l);
        }
      }
    };
    child.stdout.on('data', (c) => feed(c, 'out'));
    child.stderr.on('data', (c) => feed(c, 'err'));

    child.on('error', (err) => finish(() => reject(new CliRunError(err.message, { code: err.code, stderr }))));
    child.on('close', (status, signal) => finish(() => {
      if (outRest && onStdoutLine) onStdoutLine(outRest);
      if (errRest && onStderrLine) onStderrLine(errRest);
      if (timedOut) {
        reject(new CliRunError(`timed out after ${Math.round(timeoutMs / 1000)}s`, { code: 'ETIMEDOUT', stderr, timedOut: true }));
      } else if (overCap) {
        reject(new CliRunError(`output exceeded ${maxBytes} bytes`, { code: 'EMAXBUFFER', stderr }));
      } else if (status !== 0) {
        reject(new CliRunError(`exited with status ${status ?? signal}`, { stderr, status }));
      } else {
        resolve({ stdout, stderr, status });
      }
    }));
  });
}
