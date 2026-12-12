import { schemas } from './validation';
import { fail } from './auth';
import type { Entry, PrismaClient } from './db/client';
import type { AssetsService } from './assets';
import type { ResourceData, SpaceUser } from './types';
const { daysTogether, anniversaryInfo, isValidDate } = require('@our-little-world/shared/date');
export function today() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: process.env.TZ || 'Asia/Shanghai' }).format(
    new Date(),
  );
}
export class ResourcesService {
  constructor(
    private readonly db: PrismaClient,
    private readonly assets: AssetsService,
  ) {}
  businessDate() {
    const date = today();
    return { date, month: date.slice(0, 7) };
  }
  async shape(entry: Entry, user: SpaceUser): Promise<ResourceData> {
    const data: ResourceData = JSON.parse(entry.data);
    const result: ResourceData = {
      ...data,
      id: entry.id,
      authorId: entry.authorId,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    };
    const author = await this.db.user.findUnique({
      where: { id: entry.authorId },
      select: { nickname: true },
    });
    result.author = author;
    if (entry.kind === 'memories') result.sourceWishId = data.sourceWishId ?? null;
    if (entry.kind === 'letters') {
      result.isLocked = data.unlockDate > today();
      if (result.isLocked) delete result.content;
    }
    if (data.assetIds) {
      const rows = await this.db.asset.findMany({
        where: { id: { in: data.assetIds }, spaceId: user.spaceId },
      });
      result.assets = data.assetIds
        .map((id) => rows.find((a) => a.id === id))
        .filter(Boolean)
        .map((a) => this.assets.shape(a));
    }
    const assetId = data.assetId || data.avatarId;
    if (assetId) {
      const asset = await this.db.asset.findFirst({
        where: { id: assetId, spaceId: user.spaceId },
      });
      result.asset = asset ? this.assets.shape(asset) : null;
    }
    return result;
  }
  async list(kind: string, user: SpaceUser) {
    const rows = await this.db.entry.findMany({
      where: { kind, spaceId: user.spaceId },
      orderBy: { createdAt: 'desc' },
    });
    const memoryIdsByWishId = new Map<string, string>();
    if (kind === 'wishes' && rows.length) {
      const wishIds = new Set(rows.map((row) => row.id));
      const conversions = await this.db.$queryRaw<Array<{ id: string; sourceWishId: string }>>`
        SELECT "id", json_extract("data", '$.sourceWishId') AS "sourceWishId"
        FROM "Entry"
        WHERE "kind" = 'memories'
          AND "spaceId" = ${user.spaceId}
          AND json_type("data", '$.sourceWishId') = 'text'
      `;
      for (const conversion of conversions)
        if (wishIds.has(conversion.sourceWishId))
          memoryIdsByWishId.set(conversion.sourceWishId, conversion.id);
    }
    return Promise.all(
      rows.map(async (row) => {
        const result = await this.shape(row, user);
        if (kind === 'wishes') result.memoryId = memoryIdsByWishId.get(row.id) ?? null;
        return result;
      }),
    );
  }
  async get(kind: string, id: string, user: SpaceUser) {
    const entry = await this.db.entry.findFirst({ where: { id, kind, spaceId: user.spaceId } });
    if (!entry) fail(404, '记录不存在');
    return entry;
  }
  async validate(
    kind: string,
    input: unknown,
    user: SpaceUser,
    existing?: Entry | null,
  ): Promise<ResourceData> {
    let data: ResourceData = schemas[kind].parse(input);
    if (kind === 'wishes')
      data.completedAt =
        data.status === 'done' ? data.completedAt || new Date().toISOString() : null;
    if (kind === 'letters') {
      if (existing && JSON.parse(existing.data).unlockDate <= today())
        fail(409, '已经开启的信件不能再修改');
      if (data.unlockDate <= today()) fail(400, '请选择未来的解锁日期');
    }
    const refs = [...(data.assetIds || []), data.assetId, data.avatarId].filter(Boolean);
    if (
      refs.length &&
      (await this.db.asset.count({
        where: { id: { in: [...new Set(refs)] }, spaceId: user.spaceId },
      })) !== new Set(refs).size
    )
      fail(400, '图片不存在或不属于当前空间');
    if (kind === 'orders') {
      const menu = await this.db.entry.findMany({
        where: {
          kind: 'menu',
          spaceId: user.spaceId,
          id: { in: data.items.map((i) => i.menuItemId) },
        },
      });
      data.items = data.items.map((item) => {
        const row = menu.find((row) => row.id === item.menuItemId);
        if (!row) fail(400, '菜单已发生变化，请重新选菜');
        const dish = JSON.parse(row.data);
        return { ...item, name: dish.name, priceCents: dish.priceCents };
      });
      data.totalCents = data.items.reduce((sum, i) => sum + i.quantity * i.priceCents, 0);
    }
    return data;
  }
  async save(kind: string, user: SpaceUser, input: ResourceData, id?: string) {
    const existing = id ? await this.get(kind, id, user) : null;
    if (existing && ['letters', 'moods'].includes(kind) && existing.authorId !== user.id)
      fail(403, '只能修改自己的记录');
    const merged = existing
      ? { ...JSON.parse(existing.data), ...input }
      : kind === 'moods' && input?.date === undefined
        ? { ...input, date: today() }
        : input;
    // Order status changes preserve the immutable snapshot if menu items were removed.
    let data;
    if (
      kind === 'orders' &&
      existing &&
      Object.keys(input).every((k) => k === 'status' || k === 'note')
    ) {
      // Validate against the saved values so defaults cannot erase omitted PATCH fields.
      const patch = schemas.orders.pick({ status: true, note: true }).parse(merged);
      data = { ...JSON.parse(existing.data), ...patch };
    } else data = await this.validate(kind, merged, user, existing);
    if (kind === 'memories' && existing) {
      const sourceWishId = JSON.parse(existing.data).sourceWishId;
      if (typeof sourceWishId === 'string') data.sourceWishId = sourceWishId;
    }
    if (kind === 'moods' && !id) {
      const rows = await this.db.entry.findMany({
        where: { kind, spaceId: user.spaceId, authorId: user.id },
      });
      id = rows.find((row) => JSON.parse(row.data).date === data.date)?.id;
    }
    const entry = id
      ? await this.db.entry.update({ where: { id }, data: { data: JSON.stringify(data) } })
      : await this.db.entry.create({
          data: { kind, data: JSON.stringify(data), spaceId: user.spaceId, authorId: user.id },
        });
    return this.shape(entry, user);
  }
  async toMemory(user: SpaceUser, wishId: string) {
    const findConversion = async () => {
      const rows = await this.db.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Entry"
        WHERE "kind" = 'memories'
          AND "spaceId" = ${user.spaceId}
          AND json_type("data", '$.sourceWishId') = 'text'
          AND json_extract("data", '$.sourceWishId') = ${wishId}
        LIMIT 1
      `;
      return rows[0] ? this.db.entry.findUnique({ where: { id: rows[0].id } }) : null;
    };
    const existing = await findConversion();
    if (existing) return this.shape(existing, user);

    const wish = await this.get('wishes', wishId, user);
    const source = JSON.parse(wish.data) as ResourceData;
    if (source.status !== 'done') fail(409, '请先完成愿望再收藏为回忆');

    const data = await this.validate(
      'memories',
      {
        title: source.title,
        content: source.description || '',
        date: today(),
        assetIds: [],
        tags: ['愿望实现'],
        kind: 'couple',
      },
      user,
    );
    data.sourceWishId = wishId;
    let entry: Entry;
    try {
      entry = await this.db.entry.create({
        data: {
          kind: 'memories',
          data: JSON.stringify(data),
          spaceId: user.spaceId,
          authorId: user.id,
        },
      });
    } catch (error) {
      // A second server process may win the unique-index race after our initial lookup.
      const winner = await findConversion();
      if (!winner) throw error;
      entry = winner;
    }
    return this.shape(entry, user);
  }
  async remove(kind: string, user: SpaceUser, id: string) {
    const entry = await this.get(kind, id, user);
    if (['letters', 'moods'].includes(kind) && entry.authorId !== user.id)
      fail(403, '只能删除自己的记录');
    await this.db.entry.delete({ where: { id } });
    return { ok: true };
  }
  async baby(user: SpaceUser, body?: ResourceData) {
    const row = await this.db.entry.findFirst({ where: { spaceId: user.spaceId, kind: 'baby' } });
    if (body === undefined) return row ? this.shape(row, user) : null;
    return this.save('baby', user, body, row?.id);
  }
  async dashboard(user: SpaceUser) {
    const date = today();
    const space = await this.db.space.findUnique({ where: { id: user.spaceId } });
    const [wishes, memories, anniversaries, work, ledger, moods] = await Promise.all(
      ['wishes', 'memories', 'anniversaries', 'work', 'ledger', 'moods'].map((k) =>
        this.list(k, user),
      ),
    );
    const month = date.slice(0, 7);
    const sum = (type) =>
      ledger
        .filter((e) => e.date.startsWith(month) && e.type === type)
        .reduce((s, e) => s + e.amountCents, 0);
    const incomeCents = sum('income'),
      expenseCents = sum('expense');
    if (!space) fail(404, '空间不存在');
    return {
      date,
      daysTogether: daysTogether(space.startDate, date),
      counts: {
        wishes: wishes.length,
        memories: memories.length,
        anniversaries: anniversaries.length,
        work: work.length,
      },
      monthly: { incomeCents, expenseCents, balanceCents: incomeCents - expenseCents },
      recentMemories: memories.sort((a, b) => b.date.localeCompare(a.date)).slice(0, 4),
      upcomingAnniversaries: anniversaries
        .map((a) => ({ ...a, ...anniversaryInfo(a.date, date, { recurring: a.recurring }) }))
        .filter((a) => a.daysUntil >= 0)
        .sort((a, b) => a.daysUntil - b.daysUntil)
        .slice(0, 4),
      pendingWishes: wishes.filter((w) => w.status === 'todo').slice(0, 4),
      dueWishes: wishes
        .filter((wish) => wish.status === 'todo' && wish.targetDate && wish.targetDate <= date)
        .sort((a, b) => a.targetDate.localeCompare(b.targetDate))
        .slice(0, 4)
        .map(({ id, title, targetDate }) => ({ id, title, targetDate })),
      moods: moods.filter((m) => m.date === date),
    };
  }
  async calendar(user: SpaceUser, requestedMonth?: string) {
    const date = today();
    const month = requestedMonth || date.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(month) || !isValidDate(`${month}-01`))
      fail(400, '月份格式应为有效的 YYYY-MM');

    const [year, monthNumber] = month.split('-').map(Number);
    const kinds = ['anniversaries', 'wishes', 'letters', 'memories', 'growth', 'moods'];
    const rows = await this.db.entry.findMany({
      where: { spaceId: user.spaceId, kind: { in: kinds } },
      orderBy: { createdAt: 'asc' },
    });
    const events: Array<Record<string, any>> = [];
    const append = (event: Record<string, any>) => events.push(event);
    const moodRows = rows.filter((row) => row.kind === 'moods');
    const moodAuthors = new Map(
      (
        await this.db.user.findMany({
          where: { id: { in: moodRows.map((row) => row.authorId) } },
          select: { id: true, nickname: true },
        })
      ).map((user) => [user.id, user]),
    );

    for (const row of rows) {
      const data = JSON.parse(row.data) as ResourceData;
      if (row.kind === 'anniversaries') {
        const sourceDate = data.date as string;
        if (data.recurring) {
          const [, sourceMonth] = sourceDate.split('-').map(Number);
          if (sourceMonth !== monthNumber || year < Number(sourceDate.slice(0, 4))) continue;
          const occurrence = anniversaryInfo(sourceDate, `${month}-01`, {
            recurring: true,
          }).nextDate;
          append({
            id: `${row.id}:${occurrence}`,
            sourceId: row.id,
            kind: 'anniversary',
            date: occurrence,
            title: data.title,
            description: data.description,
            recurring: true,
            icon: data.icon,
          });
        } else if (sourceDate.startsWith(`${month}-`)) {
          append({
            id: row.id,
            sourceId: row.id,
            kind: 'anniversary',
            date: sourceDate,
            title: data.title,
            description: data.description,
            recurring: false,
            icon: data.icon,
          });
        }
      } else if (row.kind === 'wishes' && data.targetDate?.startsWith(`${month}-`)) {
        append({
          id: row.id,
          sourceId: row.id,
          kind: 'wish',
          date: data.targetDate,
          title: data.title,
          description: data.description,
        });
      } else if (row.kind === 'letters' && data.unlockDate?.startsWith(`${month}-`)) {
        append({
          id: row.id,
          sourceId: row.id,
          kind: 'letter',
          date: data.unlockDate,
          title: data.title,
          locked: data.unlockDate > date,
        });
      } else if (row.kind === 'memories' && data.date?.startsWith(`${month}-`)) {
        append({
          id: row.id,
          sourceId: row.id,
          kind: 'memory',
          date: data.date,
          title: data.title,
          description: data.content,
        });
      } else if (row.kind === 'growth' && data.date?.startsWith(`${month}-`)) {
        append({
          id: row.id,
          sourceId: row.id,
          kind: 'growth',
          date: data.date,
          title: data.title,
          description: data.content,
        });
      } else if (row.kind === 'moods' && data.date?.startsWith(`${month}-`)) {
        append({
          id: row.id,
          sourceId: row.id,
          kind: 'mood',
          date: data.date,
          title: '今天的心情',
          description: data.note || undefined,
          mood: data.mood,
          author: moodAuthors.get(row.authorId),
        });
      }
    }

    const baby = await this.db.entry.findFirst({ where: { spaceId: user.spaceId, kind: 'baby' } });
    if (baby) {
      const data = JSON.parse(baby.data) as ResourceData;
      const birthday = data.birthday as string | null | undefined;
      if (
        birthday &&
        year >= Number(birthday.slice(0, 4)) &&
        birthday.slice(5, 7) === String(monthNumber).padStart(2, '0')
      ) {
        const occurrence = anniversaryInfo(birthday, `${month}-01`, { recurring: true }).nextDate;
        append({
          id: `${baby.id}:${occurrence}`,
          sourceId: baby.id,
          kind: 'baby',
          date: occurrence,
          title: `${data.name}的生日`,
          recurring: true,
        });
      }
    }

    const kindOrder: Record<string, number> = {
      anniversary: 0,
      wish: 1,
      letter: 2,
      memory: 3,
      growth: 4,
      mood: 5,
      baby: 6,
    };
    events.sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        (kindOrder[a.kind] ?? 99) - (kindOrder[b.kind] ?? 99) ||
        a.title.localeCompare(b.title) ||
        a.sourceId.localeCompare(b.sourceId),
    );
    return { month, date, events };
  }
}
