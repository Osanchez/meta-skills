/**
 * kiro.mjs — Kiro CLI sessions.
 *
 * The one adapter with `scan` in place of files/header/events: its importer (lib/kiro/import.mjs)
 * predates that interface, and no Kiro data was available to check a rewrite against.
 */

import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { importKiroSessions } from '../../kiro/import.mjs';

const sessionsDir = (home) => join(home, '.kiro', 'sessions', 'cli');

export const adapter = {
  id: 'kiro',
  label: 'Kiro',
  installId: 'kiro',
  status: 'ready',

  presence(home) {
    try {
      readdirSync(sessionsDir(home));
      return 'found';
    } catch (err) {
      return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 'absent' : 'unreadable';
    }
  },

  /** `accept(cwd)` returns the recording folder, or null. Required: the importer without it takes every session. */
  async scan({ home = homedir(), accept, log } = {}) {
    if (typeof accept !== 'function') throw new TypeError('scan needs accept(cwd)');
    return importKiroSessions({ dir: sessionsDir(home), accept, log });
  },
};
