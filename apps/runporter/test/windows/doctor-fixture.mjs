// Synthetic inventory only. No live Windows queries or local profile access.
import { windowsDoctor } from '../../bin/paired.ts';
const current = process.argv[2] === 'ready';
const source = 'C:\\中文\\🧪\\bin\\runporter';
windowsDoctor(
  {
    admin: false,
    complete: true,
    registered: [],
    roles: ['online', 'windows-worker', 'windows-builder'].map((role, pid) => ({
      pid,
      source,
      role,
      entry: 'scheduled',
      current,
    })),
  },
  true,
);
