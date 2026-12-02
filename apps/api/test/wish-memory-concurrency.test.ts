import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { PrismaClient } from '../src/db/client';

test('simultaneous first conversions from independent clients return the one persisted memory', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'world-wish-memory-race-'));
  const databaseUrl = `file:${path.join(directory, 'test.db').replace(/\\/g, '/')}`;
  process.env.DATABASE_URL = databaseUrl;
  process.env.STORAGE_DIR = path.join(directory, 'storage');
  process.env.ASSET_SECRET = 'wish-memory-race-isolated-secret-123456';
  process.env.RUST_LOG ||= 'info';

  execFileSync(
    process.execPath,
    [require.resolve('prisma/build/index.js'), 'migrate', 'deploy', '--config', 'prisma.config.ts'],
    {
      cwd: path.join(__dirname, '..'),
      stdio: 'pipe',
      env: { ...process.env, RUST_LOG: 'info' },
    },
  );

  const { createPrismaClient } = await import('../src/db/client');
  const { ResourcesService } = await import('../src/resources');
  const { AssetsService } = await import('../src/assets');
  const clients = [createPrismaClient(databaseUrl), createPrismaClient(databaseUrl)];
  try {
    const space = await clients[0].space.create({
      data: { name: '并发收藏测试', startDate: '2024-01-01' },
    });
    const members = await Promise.all(
      ['owner', 'partner'].map((username) =>
        clients[0].user.create({
          data: {
            username,
            nickname: username,
            passwordHash: 'not-used',
            spaceId: space.id,
          },
        }),
      ),
    );
    const wish = await clients[0].entry.create({
      data: {
        kind: 'wishes',
        spaceId: space.id,
        authorId: members[0].id,
        data: JSON.stringify({ title: '一起看海', status: 'done', description: '终于实现了' }),
      },
    });

    // Hold real lookup results until both clients have observed an unconverted wish.
    // No response or database error is fabricated: SQLite decides which insert wins.
    const firstLookupSizes: number[] = [];
    const fallbackLookupSizes: number[] = [];
    const insertErrors: unknown[] = [];
    let releaseLookups!: () => void;
    const bothLookupsFinished = new Promise<void>((resolve) => {
      releaseLookups = resolve;
    });
    const services = clients.map((client) => {
      let firstLookup = true;
      const coordinatedClient = client.$extends({
        query: {
          async $queryRaw({ args, query }) {
            const rows = (await query(args)) as Array<{ id: string }>;
            if (firstLookup) {
              firstLookup = false;
              firstLookupSizes.push(rows.length);
              if (firstLookupSizes.length === clients.length) releaseLookups();
              await bothLookupsFinished;
            } else {
              fallbackLookupSizes.push(rows.length);
            }
            return rows;
          },
          entry: {
            async create({ args, query }) {
              try {
                return await query(args);
              } catch (error) {
                insertErrors.push(error);
                throw error;
              }
            },
          },
        },
      }) as unknown as PrismaClient;
      return new ResourcesService(coordinatedClient, new AssetsService(client));
    });

    const memories = await Promise.all(
      services.map((service, index) => service.toMemory(members[index], wish.id)),
    );
    assert.deepEqual(firstLookupSizes, [0, 0], 'both initial queries must see no prior conversion');
    assert.equal(insertErrors.length, 1, 'one real insert must lose the unique-index race');
    assert.equal((insertErrors[0] as { code?: string }).code, 'P2002');
    assert.deepEqual(fallbackLookupSizes, [1], 'the losing request must read the committed winner');
    assert.equal(memories[0].id, memories[1].id);
    assert.ok(memories.every((memory) => memory.sourceWishId === wish.id));

    const persisted = await clients[0].entry.findMany({
      where: { kind: 'memories', spaceId: space.id },
    });
    assert.equal(persisted.length, 1, 'concurrent first conversions must create only one memory');
    assert.equal(persisted[0].id, memories[0].id);
    assert.equal(JSON.parse(persisted[0].data).sourceWishId, wish.id);
  } finally {
    await Promise.all(clients.map((client) => client.$disconnect()));
    await rm(directory, { recursive: true, force: true });
  }
});
