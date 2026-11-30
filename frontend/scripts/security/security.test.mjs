import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installProject } from './install.mjs';

test('install runs one clean npm ci for the project and stops on failure', () => {
  const calls = [];
  installProject('/project', { runNpm: (args, project) => calls.push([args, project]) });
  assert.deepEqual(calls, [[['ci'], '/project']]);
  assert.throws(() => installProject('/project', { runNpm: () => { throw new Error('npm installation failed'); } }),
    /npm installation failed/);
});
