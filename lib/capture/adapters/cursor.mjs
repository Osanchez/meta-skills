/**
 * cursor.mjs — a placeholder. Where Cursor keeps its sessions is not confirmed (schemas/cursor.md),
 * so this only reports whether Cursor is on the machine. Nothing inside its folder is opened.
 */

import { statSync } from 'node:fs';
import { join } from 'node:path';

export const adapter = {
  id: 'cursor',
  label: 'Cursor',
  installId: 'cursor',
  status: 'pending',

  presence(home) {
    try {
      return statSync(join(home, '.cursor')).isDirectory() ? 'found' : 'absent';
    } catch (err) {
      return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? 'absent' : 'unreadable';
    }
  },

  async files() { return []; },
  async header() { return { undecided: true }; },
  async *events() { /* no format to read yet */ },
};
