// npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPublisher, PASSWORDS_FILE } from '../server/publish-core.mjs';
import { seal, unseal } from '../src/lib/seal.js';

const KEY = 'a-strong-publish-key';

/** The store interface from server/stores.mjs, in memory. */
function memStore(initial = {}) {
  const files = new Map(Object.entries(initial));
  const staged = new Map();
  return {
    mode: 'local',
    files,
    async read(p) { return files.has(p) ? String(files.get(p)) : null; },
    async readBytes(p) { return files.has(p) ? Buffer.from(files.get(p)) : null; },
    async list(dir) {
      return [...files.keys()].filter((k) => k.startsWith(dir + '/') && !k.slice(dir.length + 1).includes('/')).map((k) => k.slice(dir.length + 1));
    },
    async stage(buf) { const id = createHash('sha256').update(buf).digest('hex'); staged.set(id, buf); return id; },
    async readStaged(id) { return staged.get(id) ?? null; },
    async apply(ops) {
      for (const o of ops) {
        if (o.op === 'write') files.set(o.path, Buffer.isBuffer(o.content) ? o.content : String(o.content));
        else if (o.op === 'remove') files.delete(o.path);
        else for (const k of [...files.keys()]) if (k.startsWith(o.dir + '/')) files.delete(k);
      }
      return {};
    },
  };
}

function setup(initial) {
  const store = memStore(initial);
  const handle = createPublisher({ store, verify: async (k) => k === KEY || k === 'weak' });
  const post = (action, body = {}, key = KEY) => handle({ method: 'POST', pathname: `/__essays/${action}`, body: { key, ...body } });
  const publish = (slug, extra = {}) => post('publish', { slug, title: slug, date: '2026-11-26', body: `# ${slug}\n\nsecret text of ${slug}`, ...extra });
  const payload = (slug) => JSON.parse(store.files.get(`src/essays/${slug}.md`).split('---\n\n')[1]);
  const opens = async (slug, password) => (await unseal(payload(slug), password)) !== null;
  const secrets = async () => JSON.parse(await unseal(JSON.parse(store.files.get(PASSWORDS_FILE)), KEY));
  return { store, post, publish, payload, opens, secrets };
}

test('each private essay is sealed with only its own password', async () => {
  const { store, post, publish, payload, opens, secrets } = setup();
  assert.equal((await publish('one', { private: true, password: ' first-pw ' })).status, 200);
  assert.equal((await publish('two', { private: true, password: 'second-pw' })).status, 200);

  assert.equal(await opens('one', 'first-pw'), true);
  assert.equal(await opens('one', 'second-pw'), false, "one essay's password does not open another");
  assert.equal(await opens('two', 'second-pw'), true);
  assert.equal(payload('one').slots.length, 1);
  assert.equal(payload('one').essay, 'one', 'tells the reader page which essay the seal belongs to');
  assert.equal(store.files.get('src/essays/one.md').includes('secret text'), false);

  assert.deepEqual((await post('passwords')).json, { passwords: { one: 'first-pw', two: 'second-pw' } });
  assert.equal(String(store.files.get(PASSWORDS_FILE)).includes('first-pw'), false, 'password file is sealed');
  assert.deepEqual(await secrets(), { essays: { one: 'first-pw', two: 'second-pw' } });
});

test('no two private essays share a password', async () => {
  const { post, publish } = setup();
  await publish('one', { private: true, password: 'first-pw' });
  await publish('two', { private: true, password: 'second-pw' });

  const dup = await publish('three', { private: true, password: 'first-pw' });
  assert.equal(dup.status, 400);
  assert.match(dup.json.error, /\/essays\/one already uses that password/);
  assert.equal((await post('passwords', { slug: 'two', password: 'first-pw' })).status, 400);
  assert.equal((await post('privacy', { slug: 'two', private: true, password: 'first-pw' })).status, 200, 'already private: nothing to do');

  const none = await publish('three', { private: true });
  assert.equal(none.status, 400);
  assert.match(none.json.error, /password/);
});

test('replacing a private essay keeps its password unless a new one is sent', async () => {
  const { publish, opens } = setup();
  await publish('one', { private: true, password: 'first-pw' });
  assert.equal((await publish('one', { private: true, overwrite: true, body: 'edited' })).status, 200);
  assert.equal(await opens('one', 'first-pw'), true);
  assert.equal((await publish('one', { private: true, overwrite: true, password: 'changed-pw' })).status, 200);
  assert.equal(await opens('one', 'changed-pw'), true);
  assert.equal(await opens('one', 'first-pw'), false);
});

test('changing one essay password re-seals only that essay', async () => {
  const { store, post, publish, opens, secrets } = setup();
  await publish('one', { private: true, password: 'first-pw' });
  await publish('two', { private: true, password: 'second-pw' });
  const twoBefore = store.files.get('src/essays/two.md');

  const r = await post('passwords', { slug: 'one', password: 'new-first-pw' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.passwords, { one: 'new-first-pw', two: 'second-pw' });
  assert.equal(await opens('one', 'new-first-pw'), true);
  assert.equal(await opens('one', 'first-pw'), false, 'the old password stops working');
  assert.equal(store.files.get('src/essays/two.md'), twoBefore);
  assert.deepEqual((await secrets()).essays, { one: 'new-first-pw', two: 'second-pw' });

  assert.equal((await post('passwords', { slug: 'one', password: '' })).status, 400);
  await publish('pub');
  assert.equal((await post('passwords', { slug: 'pub', password: 'x-pw' })).status, 400, 'public essays have no password');
});

test('privacy and delete keep the password file in step', async () => {
  const { store, post, publish, opens, secrets } = setup();
  await publish('one', { private: true, password: 'first-pw' });
  await publish('two', { private: true, password: 'second-pw' });

  const pub = await post('privacy', { slug: 'one', private: false });
  assert.equal(pub.status, 200);
  assert.deepEqual(pub.json.passwords, { two: 'second-pw' });
  assert.match(store.files.get('src/essays/one.md'), /secret text of one/);

  assert.equal((await post('privacy', { slug: 'one', private: true })).status, 400, 'going private needs a password');
  assert.equal((await post('privacy', { slug: 'one', private: true, password: 'second-pw' })).status, 400);
  const priv = await post('privacy', { slug: 'one', private: true, password: 'third-pw' });
  assert.equal(priv.status, 200);
  assert.equal(await opens('one', 'third-pw'), true);

  assert.equal((await post('delete', { slug: 'two' })).status, 200);
  assert.deepEqual(await secrets(), { essays: { one: 'third-pw' } });
  assert.equal((await publish('three', { private: true, password: 'second-pw' })).status, 200, "a deleted essay's password is free again");
});

test('essays sealed with the old shared list keep opening until given their own password', async () => {
  const legacyFile = JSON.stringify(await seal(JSON.stringify({ passwords: ['old-a', 'old-b'] }), [KEY]));
  const old = JSON.stringify(await seal('# old\n\nold text', ['old-a', 'old-b']));
  const { post, publish, opens, secrets } = setup({
    [PASSWORDS_FILE]: legacyFile,
    'src/essays/old.md': `---\ntitle: old\ndate: 2026-11-07\nprivate: true\n---\n\n${old}\n`,
  });

  assert.deepEqual((await post('passwords')).json, { passwords: { old: null } });
  const taken = await publish('new', { private: true, password: 'old-a' });
  assert.equal(taken.status, 400, 'an old shared password still opens /essays/old');
  assert.match(taken.json.error, /old shared passwords/);
  assert.equal((await publish('new', { private: true, password: 'new-pw' })).status, 200);
  assert.deepEqual((await secrets()).legacy, ['old-a', 'old-b'], 'kept while an essay still needs it');

  assert.equal((await post('passwords', { slug: 'old', password: 'old-a' })).status, 200, 'may keep one of its old passwords');
  assert.equal(await opens('old', 'old-a'), true);
  assert.equal(await opens('old', 'old-b'), false, 'the rest of the shared list no longer opens it');
  assert.deepEqual(await secrets(), { essays: { new: 'new-pw', old: 'old-a' } }, 'shared list dropped once unused');
});

test('a weak publish password cannot save essay passwords', async () => {
  const { store, post } = setup();
  const r = await post('publish', { slug: 'one', title: 'one', body: 'text', private: true, password: 'first-pw' }, 'weak');
  assert.equal(r.status, 400);
  assert.match(r.json.error, /12\+ characters/);
  assert.equal(store.files.size, 0, 'nothing written');
});
