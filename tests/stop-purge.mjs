// stopInstance: default keep; purge only explicit; resolve junction before deleting.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'launcher-stop-'));
process.env.DSH_INSTANCE_ROOT = root;

const mod = await import('../index.js');

function seed(name, dir = join(root, name)) {
  mkdirSync(join(dir, 'home'), { recursive: true });
  mkdirSync(join(dir, 'soma'), { recursive: true });
  writeFileSync(join(root, 'instances.json'), JSON.stringify({
    [name]: { name, status: 'running', pid: null, port: 19001, dir, home: join(dir, 'home'), soma: join(dir, 'soma') },
  }, null, 2));
  return dir;
}

// 1) default: keep
const dir1 = seed('demo');
const r1 = await mod.stopInstance('demo', {});
assert.equal(r1.purged, false);
assert.equal(existsSync(dir1), true);

// 2) explicit purge: delete
const dir2 = seed('purge');
const r2 = await mod.stopInstance('purge', {}, { purge: true });
assert.equal(r2.purged, true);
assert.equal(existsSync(dir2), false);

// 3) config opt-in: delete
const dir3 = seed('cfg');
const r3 = await mod.stopInstance('cfg', { purgeOnStop: true });
assert.equal(r3.purged, true);
assert.equal(existsSync(dir3), false);

// 4) registry dir outside root: refuse even with purge
const outside = mkdtempSync(join(tmpdir(), 'launcher-outside-'));
mkdirSync(join(outside, 'home'), { recursive: true });
writeFileSync(join(root, 'instances.json'), JSON.stringify({
  evil: { name: 'evil', status: 'running', pid: null, port: 19002, dir: outside, home: join(outside, 'home') },
}, null, 2));
const r4 = await mod.stopInstance('evil', {}, { purge: true });
assert.equal(r4.purged, false);
assert.match(r4.purgeError, /拒绝删除/);
assert.equal(existsSync(outside), true);

// 5) junction inside root pointing outside: realpath must reject
const link = join(root, 'linked');
symlinkSync(outside, link, 'junction');
writeFileSync(join(root, 'instances.json'), JSON.stringify({
  linked: { name: 'linked', status: 'running', pid: null, port: 19003, dir: link, home: join(link, 'home') },
}, null, 2));
const r5 = await mod.stopInstance('linked', {}, { purge: true });
assert.equal(r5.purged, false);
assert.match(r5.purgeError, /拒绝删除/);
assert.equal(existsSync(outside), true);
unlinkSync(link);

rmSync(outside, { recursive: true, force: true });
rmSync(root, { recursive: true, force: true });
console.log('全部通过：5 项');
