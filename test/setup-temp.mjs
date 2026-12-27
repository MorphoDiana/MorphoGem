import {realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';

// Fixtures create projects directly, bypassing the desktop library picker.
// Give them the same canonical root before any test module creates files.
// Windows may return an 8.3 name, and macOS may return a /var alias.
const root = realpathSync.native(tmpdir());
if (process.platform === 'win32') {
  process.env.TEMP = process.env.TMP = root;
} else {
  process.env.TMPDIR = root;
}
