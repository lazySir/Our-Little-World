import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, unlink, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import request from 'supertest';
import sharp from 'sharp';
import AdmZip from 'adm-zip';
import { readSetupToken } from './setup-fixture';

let app: any, api: any, directory: string, token: string;
const auth = () => ({ Authorization: `Bearer ${token}` });
const binary = (res: any, cb: any) => {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

function duplicateZipEntry(buffer: Buffer, entryName: string): Buffer {
  const endOffset = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.notEqual(endOffset, -1, 'ZIP end record must exist');
  const centralOffset = buffer.readUInt32LE(endOffset + 16);
  const centralSize = buffer.readUInt32LE(endOffset + 12);
  const centralEnd = centralOffset + centralSize;
  let duplicate: Buffer | undefined;

  for (let offset = centralOffset; offset < centralEnd;) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50, 'central directory entry must exist');
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const entryLength = 46 + nameLength + extraLength + commentLength;
    if (buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8') === entryName) {
      duplicate = Buffer.from(buffer.subarray(offset, offset + entryLength));
      break;
    }
    offset += entryLength;
  }

  assert.ok(duplicate, `ZIP entry ${entryName} must exist`);
  const result = Buffer.concat([
    buffer.subarray(0, endOffset),
    duplicate,
    buffer.subarray(endOffset),
  ]);
  const updatedEndOffset = endOffset + duplicate.length;
  result.writeUInt16LE(result.readUInt16LE(updatedEndOffset + 8) + 1, updatedEndOffset + 8);
  result.writeUInt16LE(result.readUInt16LE(updatedEndOffset + 10) + 1, updatedEndOffset + 10);
  result.writeUInt32LE(
    result.readUInt32LE(updatedEndOffset + 12) + duplicate.length,
    updatedEndOffset + 12,
  );
  return result;
}

before(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'world-backup-recovery-'));
  process.env.DATABASE_URL = `file:${path.join(directory, 'test.db').replace(/\\/g, '/')}`;
  process.env.STORAGE_DIR = path.join(directory, 'storage');
  process.env.ASSET_SECRET = 'backup-recovery-isolated-test-secret-123456';
  process.env.AUTO_BACKUP_HOURS = '0';
  execFileSync(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy', '--config', 'prisma.config.ts'], {
    cwd: path.join(__dirname, '..'),
    stdio: 'pipe',
    env: { ...process.env, RUST_LOG: 'info' },
  });
  const { createApp } = await import('../src/app');
  app = await createApp({ logger: false });
  await app.init();
  api = request(app.getHttpServer());
  const setup = await api.post('/api/auth/setup').send({
    setupToken: readSetupToken(path.join(directory, 'storage')),
    username: 'recovery_owner',
    password: 'recovery-password-123',
    nickname: '小林',
    spaceName: '恢复审查空间',
    startDate: '2024-01-01',
  });
  assert.equal(setup.status, 201, JSON.stringify(setup.body));
  token = setup.body.token;
});

after(async () => {
  if (app) await app.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function upload(color: string) {
  const bytes = await sharp({ create: { width: 12, height: 12, channels: 3, background: color } })
    .png()
    .toBuffer();
  const response = await api.post('/api/assets').set(auth()).attach('file', bytes, {
    filename: 'recovery.png',
    contentType: 'image/png',
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body;
}

async function rewriteBackupMemoryPayload(
  backup: Buffer,
  memoryId: string,
  rewrite: (payload: string) => string,
) {
  const archive = new AdmZip(backup);
  const data = JSON.parse(archive.readAsText('data.json'));
  const memory = data.entries.find((entry: any) => entry.id === memoryId && entry.kind === 'memories');
  assert.ok(memory, 'The backup must contain the linked memory');
  memory.data = rewrite(memory.data);

  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'world-backup-rewrite-'));
  const snapshotPath = path.join(temporaryDirectory, 'database.sqlite');
  const { createPrismaClient } = await import('../src/db/client');
  const snapshotDb = createPrismaClient('file:' + snapshotPath.replace(/\\/g, '/'));
  try {
    await writeFile(snapshotPath, archive.readFile('database.sqlite')!);
    await snapshotDb.$connect();
    await snapshotDb.$executeRawUnsafe(
      'UPDATE "Entry" SET "data" = ? WHERE "id" = ?',
      memory.data,
      memoryId,
    );
  } finally {
    await snapshotDb.$disconnect();
  }
  try {
    archive.updateFile('data.json', Buffer.from(JSON.stringify(data)));
    archive.updateFile('database.sqlite', await readFile(snapshotPath));
    return archive.toBuffer();
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function rewriteBackupMemorySource(backup: Buffer, memoryId: string, sourceWishId: string) {
  return rewriteBackupMemoryPayload(backup, memoryId, (raw) => {
    const payload = JSON.parse(raw);
    payload.sourceWishId = sourceWishId;
    return JSON.stringify(payload);
  });
}

async function removeWishMemoryIndex(backup: Buffer) {
  const archive = new AdmZip(backup);
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'world-backup-legacy-'));
  const snapshotPath = path.join(temporaryDirectory, 'database.sqlite');
  const { createPrismaClient } = await import('../src/db/client');
  const snapshotDb = createPrismaClient('file:' + snapshotPath.replace(/\\/g, '/'));
  try {
    await writeFile(snapshotPath, archive.readFile('database.sqlite')!);
    await snapshotDb.$connect();
    await snapshotDb.$executeRawUnsafe('DROP INDEX IF EXISTS "Entry_memory_source_wish_key"');
  } finally {
    await snapshotDb.$disconnect();
  }
  try {
    archive.updateFile('database.sqlite', await readFile(snapshotPath));
    return archive.toBuffer();
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

test('a successful restore removes unreferenced uploads without deleting another space assets', async (t) => {
  const retained = await upload('#e5bbaa');
  const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
  assert.equal(backup.status, 200);
  const archived = new AdmZip(backup.body);
  const archivedAssets = JSON.parse(archived.readAsText('data.json')).assets;
  const retainedAsset = archivedAssets.find((asset: any) => asset.id === retained.id);
  assert.ok(retainedAsset);
  const uploadDirectory = path.join(directory, 'storage', 'uploads');
  const removed = await upload('#aae5bb');
  await writeFile(path.join(uploadDirectory, 'legacy-orphan.webp'), 'orphan');
  const { createPrismaClient } = await import('../src/db/client');
  const db = createPrismaClient();
  const otherSpace = await db.space.create({
    data: { name: '另一个空间', startDate: '2024-01-01', theme: 'cream' },
  });
  const otherSpaceAsset = await db.asset.create({
    data: {
      spaceId: otherSpace.id,
      filename: 'other-space-photo.webp',
      originalName: 'other.webp',
      mime: 'image/webp',
      size: 6,
    },
  });
  t.after(async () => {
    await db.asset.deleteMany({ where: { id: otherSpaceAsset.id } });
    await db.space.deleteMany({ where: { id: otherSpace.id } });
    await db.$disconnect();
  });
  await writeFile(path.join(uploadDirectory, otherSpaceAsset.filename), 'shared');
  const current = await api.get('/api/backup/export').set(auth());
  const removedAsset = current.body.assets.find((asset: any) => asset.id === removed.id);
  assert.ok(removedAsset);

  const restore = await api
    .post('/api/backup/restore')
    .set(auth())
    .attach('file', backup.body, { filename: 'asset-cleanup.zip' });

  assert.equal(restore.status, 201, JSON.stringify(restore.body));
  assert.deepEqual(
    (await readdir(uploadDirectory)).sort(),
    [retainedAsset.filename, otherSpaceAsset.filename].sort(),
  );
  await assert.rejects(readFile(path.join(uploadDirectory, removedAsset.filename)), {
    code: 'ENOENT',
  });
  assert.equal(
    (await api.get(removed.url)).status,
    404,
    'A removed attachment must no longer be served after restore',
  );
  assert.deepEqual(
    await readFile(path.join(uploadDirectory, otherSpaceAsset.filename)),
    Buffer.from('shared'),
  );
});

test('the SQLite adapter writes and reads DateTime values as epoch milliseconds', async () => {
  const { createPrismaClient } = await import('../src/db/client');
  const db = createPrismaClient();
  try {
    const owner = await db.user.findUniqueOrThrow({ where: { username: 'recovery_owner' } });
    const timestamp = new Date('2022-02-03T04:05:06.789Z');
    const entry = await db.entry.create({
      data: {
        id: 'adapter-timestamp-entry',
        kind: 'memories',
        data: JSON.stringify({ title: '适配器时间戳', date: '2022-02-03' }),
        spaceId: owner.spaceId,
        authorId: owner.id,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    });
    assert.equal(entry.createdAt.getTime(), timestamp.getTime());
    assert.equal(entry.updatedAt.getTime(), timestamp.getTime());
    const persisted = await db.$queryRawUnsafe<Array<{ createdAt: bigint; updatedAt: bigint }>>(
      'SELECT CAST(createdAt AS INTEGER) AS createdAt, CAST(updatedAt AS INTEGER) AS updatedAt FROM Entry WHERE id = ?',
      'adapter-timestamp-entry',
    );
    assert.deepEqual(persisted[0], {
      createdAt: BigInt(timestamp.getTime()),
      updatedAt: BigInt(timestamp.getTime()),
    });
  } finally {
    await db.entry.deleteMany({ where: { id: 'adapter-timestamp-entry' } });
    await db.$disconnect();
  }
});

test('backup logical data and SQLite snapshot cannot diverge during concurrent writes', async () => {
  const { createPrismaClient } = await import('../src/db/client');
  await upload('#bcdaee');
  const writes: Promise<any>[] = [];
  const backups: Promise<any>[] = [];
  const requests = Array.from({ length: 11 }, (_, index) => {
    if (index % 2 === 0) {
      const write = api
        .post('/api/wishes')
        .set(auth())
        .send({ title: `备份并发记录 ${index}` });
      writes.push(write);
      return write;
    }
    const backup = api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
    backups.push(backup);
    return backup;
  });
  const [writeResponses, backupResponses] = await Promise.all([
    Promise.all(writes),
    Promise.all(backups),
  ]);
  assert.equal(requests.length, 11);
  assert.ok(writeResponses.every((response: any) => response.status === 201));
  for (const backup of backupResponses) {
    assert.equal(backup.status, 200, JSON.stringify(backup.body));
    const archive = new AdmZip(backup.body);
    const data = JSON.parse(archive.readAsText('data.json'));
    const snapshotPath = path.join(directory, `concurrent-${Math.random()}.sqlite`);
    await writeFile(snapshotPath, archive.readFile('database.sqlite')!);
    const snapshotDb = createPrismaClient(`file:${snapshotPath.replace(/\\/g, '/')}`);
    try {
      const normalize = (value: any) => JSON.parse(JSON.stringify(value));
      const logicalEntries = data.entries
        .map(normalize)
        .sort((a: any, b: any) => a.id.localeCompare(b.id));
      const snapshotEntries = (await snapshotDb.entry.findMany({
        where: { spaceId: data.space.id },
      }))
        .map(normalize)
        .sort((a: any, b: any) => a.id.localeCompare(b.id));
      assert.deepEqual(snapshotEntries, logicalEntries);
    } finally {
      await snapshotDb.$disconnect();
      await unlink(snapshotPath).catch(() => {});
    }
  }
});

test('backup restore preserves legacy SQLite DateTime values at millisecond precision', async () => {
  const { createPrismaClient } = await import('../src/db/client');
  const db = createPrismaClient();
  try {
    const owner = await db.user.findUniqueOrThrow({ where: { username: 'recovery_owner' } });
    const timestamp = new Date('2021-04-05T06:07:08.123Z');
    await db.$executeRawUnsafe(
      'INSERT INTO Entry (id, kind, data, spaceId, authorId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
      'legacy-timestamp-entry',
      'memories',
      JSON.stringify({ title: '带毫秒的旧记录', date: '2021-04-05' }),
      owner.spaceId,
      owner.id,
      timestamp.getTime(),
      timestamp.getTime(),
    );
    const original = await db.entry.findUniqueOrThrow({ where: { id: 'legacy-timestamp-entry' } });
    assert.equal(original.createdAt.getTime(), timestamp.getTime());
    assert.equal(original.updatedAt.getTime(), timestamp.getTime());

    const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
    assert.equal(backup.status, 200);
    const archive = new AdmZip(backup.body);
    const archivedEntry = JSON.parse(archive.readAsText('data.json')).entries.find(
      (entry: any) => entry.id === 'legacy-timestamp-entry',
    );
    assert.equal(archivedEntry.createdAt, timestamp.toISOString());
    assert.equal(archivedEntry.updatedAt, timestamp.toISOString());

    await db.entry.delete({ where: { id: 'legacy-timestamp-entry' } });
    const restored = await api
      .post('/api/backup/restore')
      .set(auth())
      .attach('file', backup.body, { filename: 'legacy-datetime.zip' });
    assert.equal(restored.status, 201, JSON.stringify(restored.body));
    const result = await db.entry.findUniqueOrThrow({ where: { id: 'legacy-timestamp-entry' } });
    assert.equal(result.createdAt.getTime(), timestamp.getTime());
    assert.equal(result.updatedAt.getTime(), timestamp.getTime());
  } finally {
    await db.$disconnect();
  }
});

test('restore accepts an orphaned wish memory from a legacy SQLite snapshot and keeps conversion idempotent', async (t) => {
  const wish = await api.post('/api/wishes').set(auth()).send({
    title: '后来删掉的愿望',
    status: 'done',
  });
  assert.equal(wish.status, 201, JSON.stringify(wish.body));
  const memory = await api.post('/api/wishes/' + wish.body.id + '/memory').set(auth());
  assert.equal(memory.status, 201, JSON.stringify(memory.body));
  assert.equal((await api.delete('/api/wishes/' + wish.body.id).set(auth())).status, 200);

  const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
  assert.equal(backup.status, 200, JSON.stringify(backup.body));
  const archive = new AdmZip(backup.body);
  assert.equal(
    JSON.parse(archive.readAsText('data.json')).entries.some((entry: any) => entry.id === wish.body.id),
    false,
    'The exported memory must retain its link after the source wish is deleted',
  );
  const legacyBackup = await removeWishMemoryIndex(backup.body);
  const restore = await api
    .post('/api/backup/restore')
    .set(auth())
    .attach('file', legacyBackup, { filename: 'legacy-wish-memory.zip' });
  assert.equal(restore.status, 201, JSON.stringify(restore.body));

  const { createPrismaClient } = await import('../src/db/client');
  const db = createPrismaClient();
  try {
    const indexes = await db.$queryRawUnsafe<Array<{ name: string }>>(
      'SELECT name FROM sqlite_master WHERE type = \'index\' AND name = \'Entry_memory_source_wish_key\'',
    );
    assert.equal(indexes.length, 1, 'The active database must retain the conversion index');
    const existingMemory = await db.entry.findUniqueOrThrow({ where: { id: memory.body.id } });
    await assert.rejects(
      db.entry.create({
        data: {
          kind: 'memories',
          data: existingMemory.data,
          spaceId: existingMemory.spaceId,
          authorId: existingMemory.authorId,
        },
      }),
      (error: any) => error.code === 'P2002',
      'The partial unique index must prevent a second memory with the same wish source',
    );
    const retry = await api.post('/api/wishes/' + wish.body.id + '/memory').set(auth());
    assert.equal(retry.status, 201, JSON.stringify(retry.body));
    assert.equal(retry.body.id, memory.body.id);
    assert.equal(
      (await api.get('/api/memories').set(auth())).body.filter(
        (row: any) => row.sourceWishId === wish.body.id,
      ).length,
      1,
    );
  } finally {
    await db.$disconnect();
  }
  t.after(async () => {
    await api.delete('/api/memories/' + memory.body.id).set(auth());
  });
});

test('restore rejects wish-memory links to an existing non-wish or foreign-space wish', async (t) => {
  const wish = await api.post('/api/wishes').set(auth()).send({
    title: '校验愿望来源',
    status: 'done',
  });
  assert.equal(wish.status, 201, JSON.stringify(wish.body));
  const memory = await api.post('/api/wishes/' + wish.body.id + '/memory').set(auth());
  assert.equal(memory.status, 201, JSON.stringify(memory.body));
  const unrelatedMemory = await api.post('/api/memories').set(auth()).send({
    title: '无关回忆',
    date: '2026-11-21',
  });
  assert.equal(unrelatedMemory.status, 201, JSON.stringify(unrelatedMemory.body));
  const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
  assert.equal(backup.status, 200, JSON.stringify(backup.body));

  const { createPrismaClient } = await import('../src/db/client');
  const db = createPrismaClient();
  let foreignSpaceId: string | undefined;
  let foreignWishId: string | undefined;
  try {
    const foreignSpace = await db.space.create({ data: { name: '链接校验空间', startDate: '2024-01-01' } });
    foreignSpaceId = foreignSpace.id;
    const foreignUser = await db.user.create({
      data: {
        username: 'link_check_' + Date.now() + '_' + Math.floor(Math.random() * 100000),
        nickname: '校验用户',
        passwordHash: 'not-used',
        spaceId: foreignSpace.id,
      },
    });
    const foreignWish = await db.entry.create({
      data: {
        kind: 'wishes',
        data: JSON.stringify({
          title: '外部愿望',
          description: '',
          category: 'life',
          status: 'done',
          targetDate: null,
          completedAt: new Date().toISOString(),
        }),
        spaceId: foreignSpace.id,
        authorId: foreignUser.id,
      },
    });
    foreignWishId = foreignWish.id;

    const nonWishSource = await rewriteBackupMemorySource(backup.body, memory.body.id, unrelatedMemory.body.id);
    const invalidNonWish = await api
      .post('/api/backup/restore')
      .set(auth())
      .attach('file', nonWishSource, { filename: 'invalid-non-wish-source.zip' });
    assert.equal(invalidNonWish.status, 400, JSON.stringify(invalidNonWish.body));

    const foreignSource = await rewriteBackupMemorySource(backup.body, memory.body.id, foreignWish.id);
    const invalidForeign = await api
      .post('/api/backup/restore')
      .set(auth())
      .attach('file', foreignSource, { filename: 'invalid-foreign-source.zip' });
    assert.equal(invalidForeign.status, 400, JSON.stringify(invalidForeign.body));
  } finally {
    if (foreignWishId) await db.entry.deleteMany({ where: { id: foreignWishId } });
    if (foreignSpaceId) await db.space.deleteMany({ where: { id: foreignSpaceId } });
    await db.$disconnect();
  }
  t.after(async () => {
    await api.delete('/api/wishes/' + wish.body.id).set(auth());
    await api.delete('/api/memories/' + memory.body.id).set(auth());
    await api.delete('/api/memories/' + unrelatedMemory.body.id).set(auth());
  });
});

for (const foreignLast of [false, true]) {
  test(
    foreignLast
      ? 'restore rejects duplicate wish-source keys ending in a foreign wish without changing data'
      : 'restore normalizes duplicate wish-source keys before SQLite lookup and conversion',
    async (t) => {
      const wish = await api.post('/api/wishes').set(auth()).send({
        title: '重复键恢复愿望',
        status: 'done',
      });
      assert.equal(wish.status, 201, JSON.stringify(wish.body));
      const memory = await api.post('/api/wishes/' + wish.body.id + '/memory').set(auth());
      assert.equal(memory.status, 201, JSON.stringify(memory.body));
      const { createPrismaClient } = await import('../src/db/client');
      const db = createPrismaClient();
      let foreignSpaceId: string | undefined;
      let foreignWishId: string | undefined;
      t.after(async () => {
        await db.entry.deleteMany({
          where: { id: { in: [wish.body.id, memory.body.id, ...(foreignWishId ? [foreignWishId] : [])] } },
        });
        if (foreignSpaceId) await db.space.deleteMany({ where: { id: foreignSpaceId } });
        await db.$disconnect();
      });

      const foreignSpace = await db.space.create({
        data: { name: '重复键外部空间', startDate: '2024-01-01' },
      });
      foreignSpaceId = foreignSpace.id;
      const foreignUser = await db.user.create({
        data: {
          username: `duplicate_source_${foreignLast}_${Date.now()}`,
          nickname: '外部用户',
          passwordHash: 'not-used',
          spaceId: foreignSpace.id,
        },
      });
      const foreignWish = await db.entry.create({
        data: {
          kind: 'wishes',
          data: JSON.stringify({ title: '其他空间愿望', status: 'done' }),
          spaceId: foreignSpace.id,
          authorId: foreignUser.id,
        },
      });
      foreignWishId = foreignWish.id;

      const originalMemory = await db.entry.findUniqueOrThrow({ where: { id: memory.body.id } });
      const preservedMetadata = { archiveVersion: 1, caption: '保留旧备份附加字段' };
      const originalPayload = {
        ...JSON.parse(originalMemory.data),
        importMetadata: preservedMetadata,
      };
      await db.entry.update({
        where: { id: memory.body.id },
        data: { data: JSON.stringify(originalPayload) },
      });
      const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
      assert.equal(backup.status, 200, JSON.stringify(backup.body));
      const duplicateSourceBackup = await rewriteBackupMemoryPayload(
        backup.body,
        memory.body.id,
        (raw) => {
          const payload = JSON.parse(raw);
          delete payload.sourceWishId;
          const firstSource = foreignLast ? wish.body.id : foreignWish.id;
          const lastSource = foreignLast ? foreignWish.id : wish.body.id;
          return `${JSON.stringify(payload).slice(0, -1)},"sourceWishId":${JSON.stringify(firstSource)},"sourceWishId":${JSON.stringify(lastSource)}}`;
        },
      );
      const beforeRestore = await api.get('/api/backup/export').set(auth());
      assert.equal(beforeRestore.status, 200);
      const restore = await api
        .post('/api/backup/restore')
        .set(auth())
        .attach('file', duplicateSourceBackup, { filename: 'duplicate-wish-source.zip' });

      if (foreignLast) {
        assert.equal(restore.status, 400, JSON.stringify(restore.body));
        const afterRestore = await api.get('/api/backup/export').set(auth());
        assert.equal(afterRestore.status, 200);
        const { exportedAt: beforeExportedAt, ...beforeData } = beforeRestore.body;
        const { exportedAt: afterExportedAt, ...afterData } = afterRestore.body;
        assert.deepEqual(afterData, beforeData, 'rejected duplicate keys must not change current data');
        assert.deepEqual(
          await db.entry.findUniqueOrThrow({ where: { id: foreignWish.id } }),
          foreignWish,
        );
        return;
      }

      assert.equal(restore.status, 201, JSON.stringify(restore.body));
      const sqlSource = await db.$queryRaw<Array<{ sourceWishId: string }>>`
        SELECT json_extract("data", '$.sourceWishId') AS "sourceWishId"
        FROM "Entry" WHERE "id" = ${memory.body.id}
      `;
      assert.equal(sqlSource[0].sourceWishId, wish.body.id, 'SQLite must see the validated source');
      const storedMemory = await db.entry.findUniqueOrThrow({ where: { id: memory.body.id } });
      assert.equal(storedMemory.data, JSON.stringify(JSON.parse(storedMemory.data)));
      assert.deepEqual(JSON.parse(storedMemory.data).importMetadata, preservedMetadata);
      assert.equal(storedMemory.authorId, originalMemory.authorId);
      assert.equal(storedMemory.createdAt.getTime(), originalMemory.createdAt.getTime());
      const shapedMemory = (await api.get('/api/memories').set(auth())).body.find(
        (row: any) => row.id === memory.body.id,
      );
      assert.equal(shapedMemory.sourceWishId, wish.body.id);
      assert.deepEqual(shapedMemory.importMetadata, preservedMetadata);
      const listedWish = (await api.get('/api/wishes').set(auth())).body.find(
        (row: any) => row.id === wish.body.id,
      );
      assert.equal(listedWish.memoryId, memory.body.id);
      for (let attempt = 0; attempt < 2; attempt++) {
        const retry = await api.post('/api/wishes/' + wish.body.id + '/memory').set(auth());
        assert.equal(retry.status, 201, JSON.stringify(retry.body));
        assert.equal(retry.body.id, memory.body.id);
        assert.equal(retry.body.sourceWishId, wish.body.id);
      }
      const linkedMemories = await db.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Entry"
        WHERE "kind" = 'memories' AND "spaceId" = ${storedMemory.spaceId}
          AND json_extract("data", '$.sourceWishId') = ${wish.body.id}
      `;
      assert.deepEqual(linkedMemories.map((row) => row.id), [memory.body.id]);
      assert.equal(
        (await api.get('/api/memories').set(auth())).body.filter(
          (row: any) => row.sourceWishId === wish.body.id,
        ).length,
        1,
      );
    },
  );
}

test('modern backup round-trip restores a wish-memory link and preserves retry identity', async (t) => {
  const wish = await api.post('/api/wishes').set(auth()).send({
    title: '备份往返愿望',
    description: '一起完成的旅行',
    status: 'done',
  });
  assert.equal(wish.status, 201, JSON.stringify(wish.body));
  const memory = await api.post('/api/wishes/' + wish.body.id + '/memory').set(auth());
  assert.equal(memory.status, 201, JSON.stringify(memory.body));
  const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
  assert.equal(backup.status, 200, JSON.stringify(backup.body));

  assert.equal((await api.delete('/api/wishes/' + wish.body.id).set(auth())).status, 200);
  const restore = await api
    .post('/api/backup/restore')
    .set(auth())
    .attach('file', backup.body, { filename: 'wish-memory-roundtrip.zip' });
  assert.equal(restore.status, 201, JSON.stringify(restore.body));
  const restoredWish = (await api.get('/api/wishes').set(auth())).body.find(
    (row: any) => row.id === wish.body.id,
  );
  assert.equal(restoredWish.memoryId, memory.body.id);
  const restoredMemory = (await api.get('/api/memories').set(auth())).body.find(
    (row: any) => row.id === memory.body.id,
  );
  assert.equal(restoredMemory.sourceWishId, wish.body.id);

  const retry = await api.post('/api/wishes/' + wish.body.id + '/memory').set(auth());
  assert.equal(retry.status, 201, JSON.stringify(retry.body));
  assert.equal(retry.body.id, memory.body.id);
  t.after(async () => {
    await api.delete('/api/wishes/' + wish.body.id).set(auth());
    await api.delete('/api/memories/' + memory.body.id).set(auth());
  });
});

test('migrate deploy creates the wish conversion index when an older local database is missing it', async () => {
  const oldDatabaseDirectory = await mkdtemp(path.join(os.tmpdir(), 'world-old-database-'));
  const oldDatabasePath = path.join(oldDatabaseDirectory, 'old.db');
  const databaseUrl = 'file:' + oldDatabasePath.replace(/\\/g, '/');
  const migrate = () =>
    execFileSync(
      process.execPath,
      [require.resolve('prisma/build/index.js'), 'migrate', 'deploy', '--config', 'prisma.config.ts'],
      {
        cwd: path.join(__dirname, '..'),
        stdio: 'pipe',
        env: { ...process.env, DATABASE_URL: databaseUrl, RUST_LOG: 'info' },
      },
    );
  const { createPrismaClient } = await import('../src/db/client');
  const oldDb = createPrismaClient(databaseUrl);
  try {
    migrate();
    await oldDb.$connect();
    await oldDb.$executeRawUnsafe('DROP INDEX "Entry_memory_source_wish_key"');
    await oldDb.$executeRawUnsafe(
      'DELETE FROM "_prisma_migrations" WHERE migration_name = ?',
      '20261121000000_wish_memory_conversion',
    );
    await oldDb.$disconnect();

    migrate();

    await oldDb.$connect();
    const indexes = await oldDb.$queryRawUnsafe<Array<{ name: string }>>(
      'SELECT name FROM sqlite_master WHERE type = \'index\' AND name = \'Entry_memory_source_wish_key\'',
    );
    assert.equal(indexes.length, 1);
  } finally {
    await oldDb.$disconnect().catch(() => {});
    await rm(oldDatabaseDirectory, { recursive: true, force: true });
  }
});

test('a failed database restore keeps files from the pre-restore state', async () => {
  const retained = await upload('#d9bbaa');
  const record = await api.post('/api/wishes').set(auth()).send({ title: '触发数据库回滚' });
  assert.equal(record.status, 201);
  const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
  assert.equal(backup.status, 200);
  const archive = new AdmZip(backup.body);
  const backupData = JSON.parse(archive.readAsText('data.json'));
  const restoredAsset = backupData.assets.find((asset: any) => asset.id === retained.id);
  assert.ok(restoredAsset);
  const uploadDirectory = path.join(directory, 'storage', 'uploads');
  const originalBytes = Buffer.from(archive.readFile(`uploads/${restoredAsset.filename}`)!);
  const beforeRestore = await api.get(retained.url).buffer(true).parse(binary);
  assert.equal(beforeRestore.status, 200);
  assert.deepEqual(beforeRestore.body, originalBytes);
  const altered = Buffer.from(archive.readFile(`uploads/${restoredAsset.filename}`)!);
  altered[0] ^= 0xff;
  archive.updateFile(`uploads/${restoredAsset.filename}`, altered);
  const failingBackup = archive.toBuffer();
  const current = await upload('#aabbdd');
  const { createPrismaClient } = await import('../src/db/client');
  const db = createPrismaClient();
  const filesBefore = (await readdir(uploadDirectory)).sort();
  const exportBefore = await api.get('/api/backup/export').set(auth());

  try {
    await db.$executeRawUnsafe(`
      CREATE TRIGGER fail_restore_entry
      BEFORE INSERT ON "Entry"
      BEGIN SELECT RAISE(ABORT, 'forced restore failure'); END
    `);
    const originalConsoleError = console.error;
    let restore: any;
    try {
      console.error = () => {};
      restore = await api
        .post('/api/backup/restore')
        .set(auth())
        .attach('file', failingBackup, { filename: 'rollback.zip' });
    } finally {
      console.error = originalConsoleError;
    }

    assert.equal(restore.status, 500);
    assert.deepEqual((await readdir(uploadDirectory)).sort(), filesBefore);
    assert.equal((await api.get(current.url)).status, 200);
    const retainedAfter = await api.get(retained.url).buffer(true).parse(binary);
    assert.equal(retainedAfter.status, 200);
    assert.deepEqual(
      retainedAfter.body,
      originalBytes,
      'Rollback must restore overwritten attachment bytes',
    );
    assert.equal((await api.get('/api/auth/me').set(auth())).status, 200);
    const exportAfter = await api.get('/api/backup/export').set(auth());
    const { exportedAt: _beforeTime, ...before } = exportBefore.body;
    const { exportedAt: _afterTime, ...after } = exportAfter.body;
    assert.deepEqual(after, before, 'The failed transaction must preserve all database records');
  } finally {
    await db.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_restore_entry');
    await db.$disconnect();
  }
});

test('restore safety archives use unique names and retain only the latest seven', async () => {
  const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
  assert.equal(backup.status, 200);
  const backupDirectory = path.join(directory, 'storage', 'backups');
  await mkdir(backupDirectory, { recursive: true });
  for (let index = 0; index < 8; index++) {
    await writeFile(
      path.join(backupDirectory, `before-restore-${1000000000000 + index}.zip`),
      'old',
    );
  }
  await writeFile(path.join(backupDirectory, 'auto-1000000000000.zip'), 'scheduled');

  const now = Date.now;
  const fixedNow = now();
  let firstName: string;
  let secondName: string;
  Date.now = () => fixedNow;
  try {
    const restore = () =>
      api
        .post('/api/backup/restore')
        .set(auth())
        .attach('file', backup.body, { filename: 'safety-retention.zip' });
    const first = await restore();
    const second = await restore();
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(second.status, 201, JSON.stringify(second.body));
    firstName = first.body.safetyBackup;
    secondName = second.body.safetyBackup;
  } finally {
    Date.now = now;
  }

  const files = await readdir(backupDirectory);
  const safetyFiles = files.filter((name) => name.startsWith('before-restore-'));
  assert.notEqual(firstName!, secondName!);
  assert.ok(
    Number(secondName!.match(/^before-restore-(\d+)/)?.[1]) >
      Number(firstName!.match(/^before-restore-(\d+)/)?.[1]),
    'A later restore must sort newer even when Date.now has not advanced',
  );
  assert.equal(safetyFiles.length, 7);
  assert.ok(safetyFiles.includes(firstName!));
  assert.ok(safetyFiles.includes(secondName!));
  assert.ok(
    files.includes('auto-1000000000000.zip'),
    'Restore retention must not remove auto backups',
  );
});

test('valid backup repairs a missing photo while the safety copy records the gap and keeps current data', async (t) => {
  const lostPhoto = await upload('#e5bbaa'),
    keptPhoto = await upload('#aae5bb');
  const memory = await api
    .post('/api/memories')
    .set(auth())
    .send({
      title: '需要恢复的照片',
      date: '2026-11-17',
      assetIds: [lostPhoto.id, keptPhoto.id],
    });
  assert.equal(memory.status, 201);
  const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
  assert.equal(backup.status, 200);
  const original = new AdmZip(backup.body);
  const completeManifest = JSON.parse(original.readAsText('manifest.json'));
  assert.equal(completeManifest.complete, true);
  assert.deepEqual(completeManifest.missingAssets, []);
  const originalData = JSON.parse(original.readAsText('data.json'));
  const lost = originalData.assets.find((asset: any) => asset.id === lostPhoto.id);
  const kept = originalData.assets.find((asset: any) => asset.id === keptPhoto.id);
  t.after(() =>
    writeFile(
      path.join(directory, 'storage', 'uploads', lost.filename),
      original.readFile(`uploads/${lost.filename}`)!,
    ),
  );
  const newerPhoto = await upload('#bbaae5');
  const newer = await api
    .post('/api/work')
    .set(auth())
    .send({
      title: '备份后新写的手记',
      date: '2026-11-17',
      content: '这份当前记录也要留在保护副本里',
      assetIds: [newerPhoto.id],
    });
  assert.equal(newer.status, 201);
  await unlink(path.join(directory, 'storage', 'uploads', lost.filename));
  assert.equal((await api.get(lostPhoto.url)).status, 404);
  const restore = await api
    .post('/api/backup/restore')
    .set(auth())
    .attach('file', backup.body, { filename: 'valid-backup.zip' });
  assert.equal(restore.status, 201, JSON.stringify(restore.body));
  assert.equal(restore.body.safetyMissingAssets, 1);
  const restored = await api.get(lostPhoto.url).buffer(true).parse(binary);
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.body, original.readFile(`uploads/${lost.filename}`));
  assert.equal((await api.get('/api/auth/me').set(auth())).status, 200);
  assert.ok(
    !(await api.get('/api/work').set(auth())).body.some((row: any) => row.id === newer.body.id),
  );

  const safety = new AdmZip(
    await readFile(path.join(directory, 'storage', 'backups', restore.body.safetyBackup)),
  );
  const manifest = JSON.parse(safety.readAsText('manifest.json'));
  const currentData = JSON.parse(safety.readAsText('data.json'));
  assert.equal(manifest.complete, false);
  assert.deepEqual(manifest.missingAssets, [{ id: lostPhoto.id, filename: lost.filename }]);
  assert.ok(
    currentData.entries.some((row: any) => row.id === newer.body.id),
    'Safety data must retain records created after the chosen backup',
  );
  assert.ok(
    currentData.assets.some((asset: any) => asset.id === lostPhoto.id),
    'Missing file metadata must remain traceable',
  );
  assert.ok(safety.getEntry('database.sqlite'));
  assert.equal(safety.getEntry(`uploads/${lost.filename}`), null);
  assert.deepEqual(
    safety.readFile(`uploads/${kept.filename}`),
    original.readFile(`uploads/${kept.filename}`),
  );
  const newerAsset = currentData.assets.find((asset: any) => asset.id === newerPhoto.id);
  assert.ok(
    safety.readFile(`uploads/${newerAsset.filename}`),
    'Safety copy must keep other current photos',
  );
  const incompleteRestore = await api
    .post('/api/backup/restore')
    .set(auth())
    .attach('file', safety.toBuffer(), { filename: 'incomplete-safety.zip' });
  assert.equal(incompleteRestore.status, 400);
  assert.match(incompleteRestore.body.message, /保护副本的附件不完整/);
  assert.equal((await api.get(lostPhoto.url)).status, 200);
  assert.ok(
    !(await api.get('/api/work').set(auth())).body.some((row: any) => row.id === newer.body.id),
    'An incomplete protection archive must not change the restored records',
  );
});

test('ordinary complete backups reject missing photo files', async (t) => {
  const photo = await upload('#abcdef');
  const snapshot = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
  assert.equal(snapshot.status, 200);
  const original = new AdmZip(snapshot.body);
  const asset = JSON.parse(original.readAsText('data.json')).assets.find(
    (row: any) => row.id === photo.id,
  );
  t.after(() =>
    writeFile(
      path.join(directory, 'storage', 'uploads', asset.filename),
      original.readFile(`uploads/${asset.filename}`)!,
    ),
  );
  await unlink(path.join(directory, 'storage', 'uploads', asset.filename));
  const incomplete = await api.get('/api/backup/download').set(auth());
  assert.equal(incomplete.status, 409);
  assert.equal(
    incomplete.body.message,
    '有照片文件缺失，请先使用以前保存的完整备份恢复，再重新备份',
  );
});

test('an invalid zip changes neither the current records nor the available files', async () => {
  const created = await api
    .post('/api/wishes')
    .set(auth())
    .send({ title: '坏备份不能改变这条记录' });
  assert.equal(created.status, 201);
  const exportBefore = await api.get('/api/backup/export').set(auth());
  const fileNames = await readdir(path.join(directory, 'storage', 'uploads'));
  const filesBefore = await Promise.all(
    fileNames.map((filename) => readFile(path.join(directory, 'storage', 'uploads', filename))),
  );
  const invalid = await api
    .post('/api/backup/restore')
    .set(auth())
    .attach('file', Buffer.from('invalid zip'), { filename: 'bad.zip' });
  assert.equal(invalid.status, 400);
  const exportAfter = await api.get('/api/backup/export').set(auth());
  const { exportedAt: _beforeTime, ...before } = exportBefore.body;
  const { exportedAt: _afterTime, ...after } = exportAfter.body;
  assert.deepEqual(after, before);
  assert.deepEqual(await readdir(path.join(directory, 'storage', 'uploads')), fileNames);
  assert.deepEqual(
    await Promise.all(
      fileNames.map((filename) => readFile(path.join(directory, 'storage', 'uploads', filename))),
    ),
    filesBefore,
  );
});

test('restore requires a complete archive and matching SQLite snapshot before changing data', async () => {
  const created = await api
    .post('/api/wishes')
    .set(auth())
    .send({ title: '当前数据必须保留' });
  assert.equal(created.status, 201);
  const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
  assert.equal(backup.status, 200);
  const exportBefore = await api.get('/api/backup/export').set(auth());
  const backupDirectory = path.join(directory, 'storage', 'backups');
  const uploadDirectory = path.join(directory, 'storage', 'uploads');
  const filesBefore = await readdir(uploadDirectory);
  const backupsBefore = await readdir(backupDirectory).catch((error: any) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const assertRejectedWithoutChanges = async (bytes: Buffer, filename: string) => {
    const response = await api
      .post('/api/backup/restore')
      .set(auth())
      .attach('file', bytes, { filename });
    assert.equal(response.status, 400, JSON.stringify(response.body));
    const exportAfter = await api.get('/api/backup/export').set(auth());
    const { exportedAt: _beforeTime, ...before } = exportBefore.body;
    const { exportedAt: _afterTime, ...after } = exportAfter.body;
    assert.deepEqual(after, before);
    assert.deepEqual(await readdir(uploadDirectory), filesBefore);
    assert.deepEqual(await readdir(backupDirectory).catch((error: any) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    }), backupsBefore);
  };

  for (const name of ['manifest.json', 'data.json', 'database.sqlite']) {
    const missingRequiredFile = new AdmZip(backup.body);
    missingRequiredFile.deleteFile(name);
    await assertRejectedWithoutChanges(
      missingRequiredFile.toBuffer(),
      'missing-' + name.replace('.json', '').replace('.sqlite', '') + '.zip',
    );
  }

  const missingCompleteFlag = new AdmZip(backup.body);
  const manifest = JSON.parse(missingCompleteFlag.readAsText('manifest.json'));
  delete manifest.complete;
  missingCompleteFlag.updateFile('manifest.json', Buffer.from(JSON.stringify(manifest)));
  await assertRejectedWithoutChanges(missingCompleteFlag.toBuffer(), 'missing-complete-flag.zip');

  const corruptDatabase = new AdmZip(backup.body);
  corruptDatabase.updateFile('database.sqlite', Buffer.from('not a sqlite database'));
  await assertRejectedWithoutChanges(corruptDatabase.toBuffer(), 'corrupt-database.zip');

  const divergentData = new AdmZip(backup.body);
  const data = JSON.parse(divergentData.readAsText('data.json'));
  const wish = data.entries.find((row: any) => row.id === created.body.id);
  assert.ok(wish);
  wish.data = JSON.stringify({ title: '逻辑数据与 SQLite 快照不一致' });
  divergentData.updateFile('data.json', Buffer.from(JSON.stringify(data)));
  await assertRejectedWithoutChanges(divergentData.toBuffer(), 'divergent-snapshot.zip');
});

test('restore rejects duplicate archive entry names before changing data or files', async () => {
  const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
  assert.equal(backup.status, 200);
  const duplicate = duplicateZipEntry(backup.body, 'data.json');
  const exportBefore = await api.get('/api/backup/export').set(auth());
  const uploadDirectory = path.join(directory, 'storage', 'uploads');
  const backupDirectory = path.join(directory, 'storage', 'backups');
  await Promise.all([
    mkdir(uploadDirectory, { recursive: true }),
    mkdir(backupDirectory, { recursive: true }),
  ]);
  const uploadFilesBefore = await readdir(uploadDirectory);
  const backupFilesBefore = await readdir(backupDirectory);

  const restore = await api
    .post('/api/backup/restore')
    .set(auth())
    .attach('file', duplicate, { filename: 'duplicate-entry.zip' });

  assert.equal(restore.status, 400);
  const exportAfter = await api.get('/api/backup/export').set(auth());
  const { exportedAt: _beforeTime, ...before } = exportBefore.body;
  const { exportedAt: _afterTime, ...after } = exportAfter.body;
  assert.deepEqual(after, before);
  assert.deepEqual(await readdir(uploadDirectory), uploadFilesBefore);
  assert.deepEqual(await readdir(backupDirectory), backupFilesBefore);
});

test('restore rejects case-insensitive upload filename collisions before changing data or files', async () => {
  const photo = await upload('#8a6b4c');
  const backup = await api.get('/api/backup/download').set(auth()).buffer(true).parse(binary);
  assert.equal(backup.status, 200);
  const archive = new AdmZip(backup.body);
  const data = JSON.parse(archive.readAsText('data.json'));
  const original = data.assets.find((asset: any) => asset.id === photo.id);
  assert.ok(original);
  const collidingFilename = `${original.filename.slice(0, -5).toUpperCase()}.webp`;
  assert.notEqual(collidingFilename, original.filename);
  const collidingBytes = await sharp({
    create: { width: 12, height: 12, channels: 3, background: '#4c6b8a' },
  })
    .webp()
    .toBuffer();
  data.assets.push({
    ...original,
    id: 'case-collision-asset',
    filename: collidingFilename,
    size: collidingBytes.length,
  });
  archive.updateFile('data.json', Buffer.from(JSON.stringify(data)));
  archive.addFile(`uploads/${collidingFilename}`, collidingBytes);
  const collisionBackup = archive.toBuffer();
  const exportBefore = await api.get('/api/backup/export').set(auth());
  const uploadDirectory = path.join(directory, 'storage', 'uploads');
  const backupDirectory = path.join(directory, 'storage', 'backups');
  await Promise.all([
    mkdir(uploadDirectory, { recursive: true }),
    mkdir(backupDirectory, { recursive: true }),
  ]);
  const uploadFilesBefore = await readdir(uploadDirectory);
  const backupFilesBefore = await readdir(backupDirectory);

  const restore = await api
    .post('/api/backup/restore')
    .set(auth())
    .attach('file', collisionBackup, { filename: 'case-collision.zip' });

  assert.equal(restore.status, 400);
  const exportAfter = await api.get('/api/backup/export').set(auth());
  const { exportedAt: _beforeTime, ...before } = exportBefore.body;
  const { exportedAt: _afterTime, ...after } = exportAfter.body;
  assert.deepEqual(after, before);
  assert.deepEqual(await readdir(uploadDirectory), uploadFilesBefore);
  assert.deepEqual(await readdir(backupDirectory), backupFilesBefore);
});
