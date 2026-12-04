// stopInstance must remove the instance dir by default, and keep it with purge:false.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'launcher-stop-'));
process.env.DSH_INSTANCE_ROOT = root;

const mod = await import('../index.js');

function seed(name) {
  const dir = join(root, name);
  mkdirSync(join(dir, 'home'), { recursive: true });
  mkdirSync(join(dir, 'soma'), { recursive: true });
  writeFileSync(join(root, 'instances.json'), JSON.stringify({
    [name]: { name, status: 'running', pid: null, port: 19001, dir, home: join(dir, 'home'), soma: join(dir, 'soma') },
  }, null, 2));
  return dir;
}

const dir1 = seed('demo');
const r1 = await mod.stopInstance('demo', {});
assert.equal(r1.purged, true);
assert.equal(existsSync(dir1), false);

const dir2 = seed('keep');
const r2 = await mod.stopInstance('keep', {}, { purge: false });
assert.equal(r2.purged, false);
assert.equal(existsSync(dir2), true);

const outside = mkdtempSync(join(tmpdir(), 'launcher-outside-'));
mkdirSync(join(outside, 'home'), { recursive: true });
writeFileSync(join(root, 'instances.json'), JSON.stringify({
  evil: { name: 'evil', status: 'running', pid: null, port: 19002, dir: outside, home: join(outside, 'home') },
}, null, 2));
const r3 = await mod.stopInstance('evil', {});
assert.equal(r3.purged, false);
assert.match(r3.purgeError, /拒绝删除/);
assert.equal(existsSync(outside), true);
rmSync(outside, { recursive: true, force: true });

rmSync(root, { recursive: true, force: true });
console.log('全部通过：3 项');
