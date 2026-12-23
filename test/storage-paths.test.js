import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';
import { deliveryJournalDirectory } from '../src/storage-paths.js';
import { DeliveryJournal } from '../src/delivery-journal.js';

test('an unset or empty AUTH_DIR keeps delivery records under the default /data volume', () => {
  for (const authDirectory of [undefined, '']) {
    assert.equal(deliveryJournalDirectory(authDirectory), normalize('/data/whatsapp-deliveries'));
    assert.notEqual(deliveryJournalDirectory(authDirectory), 'whatsapp-deliveries');
  }
});

test('an explicit AUTH_DIR retains its existing sibling journal location', () => {
  assert.equal(deliveryJournalDirectory('/mounted/gate/session'), normalize('/mounted/gate/whatsapp-deliveries'));
  assert.equal(deliveryJournalDirectory('state/session'), normalize('state/whatsapp-deliveries'));
});

test('configured-volume delivery deduplication survives restart without changing authentication files', async () => {
  const volume = await mkdtemp(join(tmpdir(), 'gate-storage-paths-'));
  const authDirectory = join(volume, 'whatsapp-auth');
  const sessionFile = join(authDirectory, 'synthetic-session.json');
  const directory = deliveryJournalDirectory(authDirectory);
  let sends = 0;
  const bot = {
    snapshot: () => ({ status: 'connected' }),
    sendTo: async () => { sends++; return { key: { id: 'synthetic-provider-id' } }; }
  };
  const body = { to: '5511999999999', text: 'Mensagem sintética', deliveryKey: 'storage-regression' };
  try {
    await mkdir(authDirectory);
    await writeFile(sessionFile, 'synthetic-session-kept');
    assert.equal((await new DeliveryJournal({ directory, bot }).deliver(body)).duplicate, false);
    assert.equal((await new DeliveryJournal({ directory: deliveryJournalDirectory(authDirectory), bot }).deliver(body)).duplicate, true);
    assert.equal(sends, 1);
    assert.equal((await readdir(directory)).length, 1);
    assert.equal(await readFile(sessionFile, 'utf8'), 'synthetic-session-kept');
    assert.deepEqual(await readdir(authDirectory), ['synthetic-session.json']);
  } finally {
    assert.equal(dirname(resolve(volume)), resolve(tmpdir()));
    await rm(volume, { recursive: true, force: true });
  }
});
