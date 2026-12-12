import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc';
import { proxyRefs, ref } from 'vue';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const vue = require('vue');

function compilePage(path: string, kind: 'baby' | 'ledger' | 'work', initialItems: any[]) {
  const filename = fileURLToPath(new URL(path, import.meta.url));
  const descriptor = parse(readFileSync(filename, 'utf8'), { filename }).descriptor;
  const script = compileScript(descriptor, { id: `filtered-empty-${kind}` });
  const items = ref(initialItems);
  const saveResult = ref(true);
  const refs = {
    session: { theme: 'cream', user: { nickname: '我' } },
    items,
    hasLoaded: ref(true),
    loading: ref(false),
    error: ref(''),
    saving: ref(false),
    editor: ref(false),
    formError: ref(''),
    load() {},
    async save(data: any, id?: string) {
      if (!saveResult.value) return false;
      if (!id) items.value.push({ id: 'new-record', ...data });
      return true;
    },
    remove() {},
  };
  const serverBusinessDate = ref('2026-11-21');
  const previewCalls: { assets: any[]; index: number }[] = [];
  const emptyStateComponent = { name: 'EmptyState' };
  const imports: Record<string, any> = {
    '../../components/EmptyState.vue': emptyStateComponent,
    '../../lib/useResource': { useResource: () => refs },
    '../../lib/calendar-source': {
      useCalendarSource: () => ({ calendarSource: ref(undefined), clearCalendarSource() {} }),
    },
    '../../lib/api': {
      request: async () => null,
      notify() {},
      navigate() {},
      confirm: async () => true,
      assetUrl: () => '',
      previewPhotos(assets: any[], index: number) {
        previewCalls.push({ assets, index });
      },
      refreshAssetOnError() {},
    },
    '../../lib/domain': {
      today: () => '2026-11-21',
      serverBusinessDate,
      splitTags: (value: string) => value.split(',').filter(Boolean),
      money: (value: number) => String(value),
      centsFromInput: (value: string) => Number(value),
      daysBetween: () => 0,
    },
    '@our-little-world/shared/baby-album': { collectBabyAlbumPhotos: () => [] },
    '@dcloudio/uni-app': { onShow() {}, onPullDownRefresh() {}, onResize() {} },
  };
  function evaluate(source: string, dependencies: Record<string, any> = imports) {
    const module = { exports: {} as any };
    new Function(
      'require',
      'module',
      'exports',
      ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText,
    )(
      (name: string) => dependencies[name] || (name.endsWith('.vue') ? {} : require(name)),
      module,
      module.exports,
    );
    return module.exports;
  }
  const view = evaluate(script.content).default.setup({}, { expose() {} });
  const compiledTemplate = compileTemplate({
    source: descriptor.template!.content,
    filename,
    id: `filtered-empty-${kind}`,
    compilerOptions: { isCustomElement: () => true, bindingMetadata: script.bindings },
  });
  assert.deepEqual(compiledTemplate.errors, []);
  const render = evaluate(compiledTemplate.code, {
    vue: {
      ...vue,
      resolveComponent: (name: string) => (name === 'EmptyState' ? emptyStateComponent : name),
      withDirectives: (node: any) => node,
    },
  }).render;
  const context = proxyRefs(view);
  return { view, items, previewCalls, saveResult, render: () => render(context, [], {}, context) };
}

function childrenOf(value: any): any {
  if (Array.isArray(value)) return value;
  const children = value?.children;
  if (Array.isArray(children)) return children;
  if (children && typeof children === 'object' && typeof children.default === 'function')
    return children.default();
  return [];
}

function findNode(value: any, predicate: (node: any) => boolean): any {
  if (!value || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const child of value) {
      const found = findNode(child, predicate);
      if (found) return found;
    }
    return undefined;
  }
  if (predicate(value)) return value;
  return findNode(childrenOf(value), predicate);
}

function debugTree(value: any): any {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(debugTree);
  return {
    type: typeof value.type === 'string' ? value.type : typeof value.type,
    props: value.props,
    children: debugTree(value.children),
  };
}

function findEmptyState(value: any): any {
  return findNode(
    value,
    (node) =>
      (node.type === 'EmptyState' || node.type?.name === 'EmptyState') &&
      typeof node.props?.title === 'string' &&
      typeof node.props?.description === 'string' &&
      typeof node.props?.action === 'string',
  );
}

test('baby growth search and type filters offer a clear-filter empty state', () => {
  const page = compilePage('../src/pages/baby/index.vue', 'baby', [
    {
      id: 'growth-1',
      title: '第一次翻身',
      content: '今天学会翻身',
      type: 'milestone',
      date: '2026-11-20',
    },
  ]);
  page.view.query.value = '没有这条记录';
  page.view.filter.value = 'feeding';

  const emptyState = findEmptyState(page.render());
  assert.ok(emptyState);
  assert.equal(emptyState.props.title, '没有匹配的成长记录');
  assert.equal(emptyState.props.action, '清除筛选');
  emptyState.props.onAction();
  assert.equal(page.view.query.value, '');
  assert.equal(page.view.filter.value, 'all');
  assert.equal(page.view.filtered.value.length, 1);
});

test('ledger clearing detail filters preserves the selected historical month', () => {
  const page = compilePage('../src/pages/ledger/index.vue', 'ledger', [
    { id: 'ledger-nov', date: '2026-11-05', type: 'income', amountCents: 2000, category: '收入' },
    { id: 'ledger-oct', date: '2026-10-05', type: 'income', amountCents: 1000, category: '收入' },
  ]);
  page.view.selectMonth('2026-10');
  page.view.filter.value = 'expense';

  const emptyState = findEmptyState(page.render());
  assert.ok(emptyState);
  assert.equal(emptyState.props.title, '没有匹配的账本记录');
  assert.equal(emptyState.props.action, '清除筛选');
  emptyState.props.onAction();
  assert.equal(page.view.month.value, '2026-10');
  assert.equal(page.view.filter.value, 'all');
  assert.deepEqual(
    page.view.filtered.value.map((record: any) => record.id),
    ['ledger-oct'],
  );
});

test('choosing a ledger month supplies context rather than a detail filter', () => {
  const page = compilePage('../src/pages/ledger/index.vue', 'ledger', []);
  page.view.selectMonth('2026-11');

  assert.equal(page.view.hasFilter.value, false);
  assert.equal(findEmptyState(page.render()).props.title, '这一页账本还是空的');
});

test('ledger separates historical full-month totals from matching detail totals', () => {
  const page = compilePage('../src/pages/ledger/index.vue', 'ledger', [
    {
      id: 'income',
      date: '2026-10-01',
      type: 'income',
      amountCents: 100000,
      category: '工资',
      payer: '我',
    },
    {
      id: 'food',
      date: '2026-10-05',
      type: 'expense',
      amountCents: 12000,
      category: '餐饮',
      payer: '我',
    },
    {
      id: 'rent',
      date: '2026-10-06',
      type: 'expense',
      amountCents: 60000,
      category: '住房',
      payer: '我们',
    },
    {
      id: 'other-month',
      date: '2026-11-01',
      type: 'expense',
      amountCents: 99000,
      category: '购物',
    },
  ]);
  page.view.selectMonth('2026-10');
  page.view.query.value = ' 餐饮 ';
  page.view.filter.value = 'expense';

  assert.equal(page.view.monthLabel.value, '2026 年 10 月');
  assert.deepEqual(page.view.summary.value, { income: 100000, expense: 72000 });
  assert.deepEqual(page.view.matchingSummary.value, { count: 1, income: 0, expense: 12000 });
  assert.equal(page.view.expenseHint.value, '支出最多：住房 · 60000，占整月支出 83%');

  page.view.query.value = '没有匹配';
  assert.deepEqual(page.view.matchingSummary.value, { count: 0, income: 0, expense: 0 });
  assert.deepEqual(page.view.summary.value, { income: 100000, expense: 72000 });
});

test('ledger reports tied largest expense categories and an explicit no-expense state', () => {
  const page = compilePage('../src/pages/ledger/index.vue', 'ledger', [
    { id: 'food', date: '2026-10-05', type: 'expense', amountCents: 12000, category: '餐饮' },
    { id: 'travel', date: '2026-10-06', type: 'expense', amountCents: 12000, category: '交通' },
    { id: 'income', date: '2026-11-01', type: 'income', amountCents: 100000, category: '工资' },
  ]);
  page.view.selectMonth('2026-10');
  assert.equal(page.view.expenseHint.value, '支出并列最多：餐饮、交通 · 各 12000');
  page.view.selectMonth('2026-11');
  assert.equal(page.view.expenseHint.value, '所选月份暂无支出记录，暂不能比较分类。');
});

test('ledger returns to the business month independently from detail conditions', () => {
  const page = compilePage('../src/pages/ledger/index.vue', 'ledger', []);
  page.view.selectMonth('2026-10');
  page.view.query.value = ' 餐饮 ';
  page.view.filter.value = 'expense';

  page.view.resetMonth();
  assert.equal(page.view.month.value, '2026-11');
  assert.equal(page.view.monthSelected.value, false);
  assert.equal(page.view.query.value, ' 餐饮 ');
  assert.equal(page.view.filter.value, 'expense');
});

test('ledger rendered controls clear conditions and return to this month independently', () => {
  const page = compilePage('../src/pages/ledger/index.vue', 'ledger', []);
  page.view.selectMonth('2026-10');
  page.view.query.value = '餐饮';
  const findControl = (name: string) =>
    findNode(
      page.render(),
      (node) => node.type === 'button' && String(node.props?.class || '').includes(name),
    );

  const clear = findControl('detail-reset');
  assert.ok(clear);
  clear.props.onClick();
  assert.equal(page.view.query.value, '');
  assert.equal(page.view.month.value, '2026-10');
  assert.equal(findControl('detail-reset'), undefined);

  const reset = findControl('month-reset');
  assert.ok(reset);
  reset.props.onClick();
  assert.equal(page.view.month.value, '2026-11');
  assert.equal(findControl('month-reset'), undefined);
});

test('a new ledger entry becomes visible in its date month after successful save', async () => {
  const page = compilePage('../src/pages/ledger/index.vue', 'ledger', []);
  page.view.selectMonth('2026-10');
  page.view.query.value = '旧条件';
  page.view.filter.value = 'income';
  page.view.openNew();
  page.view.amount.value = '120';
  await page.view.saveForm();

  assert.equal(page.view.month.value, '2026-11');
  assert.equal(page.view.monthSelected.value, true);
  assert.equal(page.view.query.value, '');
  assert.equal(page.view.filter.value, 'all');
  assert.deepEqual(
    page.view.filtered.value.map((record: any) => record.id),
    ['new-record'],
  );
});

test('failed ledger creation retains the month, conditions and draft', async () => {
  const page = compilePage('../src/pages/ledger/index.vue', 'ledger', []);
  page.view.selectMonth('2026-10');
  page.view.query.value = '旧条件';
  page.view.filter.value = 'income';
  page.view.openNew();
  page.view.amount.value = '120';
  page.saveResult.value = false;
  await page.view.saveForm();

  assert.equal(page.view.month.value, '2026-10');
  assert.equal(page.view.query.value, '旧条件');
  assert.equal(page.view.filter.value, 'income');
  assert.equal(page.view.amount.value, '120');
});

test('editing a ledger entry retains the existing browsing context', async () => {
  const item = {
    id: 'food',
    date: '2026-10-05',
    type: 'expense',
    amountCents: 12000,
    category: '餐饮',
  };
  const page = compilePage('../src/pages/ledger/index.vue', 'ledger', [item]);
  page.view.selectMonth('2026-10');
  page.view.query.value = '餐饮';
  page.view.filter.value = 'expense';
  page.view.edit(item);
  page.view.form.date = '2026-11-05';
  await page.view.saveForm();

  assert.equal(page.view.month.value, '2026-10');
  assert.equal(page.view.query.value, '餐饮');
  assert.equal(page.view.filter.value, 'expense');
});

test('ledger search matches category, note, and payer with normalized whitespace and case', () => {
  const page = compilePage('../src/pages/ledger/index.vue', 'ledger', [
    {
      id: 'ledger-match',
      date: '2026-11-05',
      type: 'expense',
      amountCents: 2000,
      category: 'Food',
      note: '晚餐小灯',
      payer: 'Xiao Xiong',
    },
    {
      id: 'ledger-other',
      date: '2026-11-06',
      type: 'expense',
      amountCents: 1000,
      category: '出行',
      note: '打车',
      payer: '另一位',
    },
  ]);

  const searchInput = findNode(
    page.render(),
    (node) => node.type === 'input' && node.props?.class === 'search',
  );
  assert.equal(searchInput?.props?.['aria-label'], '搜索分类、备注或付款人');

  for (const query of ['  FOOD  ', ' 小灯 ', ' xIaO xIoNg ']) {
    page.view.query.value = query;
    assert.deepEqual(
      page.view.filtered.value.map((record: any) => record.id),
      ['ledger-match'],
    );
  }
});

test('ledger search empty state clears the query and restores matching records', () => {
  const page = compilePage('../src/pages/ledger/index.vue', 'ledger', [
    {
      id: 'ledger-match',
      date: '2026-11-05',
      type: 'expense',
      amountCents: 2000,
      category: '餐饮',
      note: '周末晚餐',
      payer: '我们',
    },
  ]);
  page.view.query.value = '不存在的账目';

  const emptyState = findEmptyState(page.render());
  assert.ok(emptyState);
  assert.equal(emptyState.props.title, '没有匹配的账本记录');
  assert.equal(emptyState.props.action, '清除筛选');
  emptyState.props.onAction();
  assert.equal(page.view.query.value, '');
  assert.deepEqual(
    page.view.filtered.value.map((record: any) => record.id),
    ['ledger-match'],
  );
});

test('work search offers a clear-filter empty state and resets the query', () => {
  const page = compilePage('../src/pages/work/index.vue', 'work', [
    {
      id: 'work-1',
      title: '项目复盘',
      content: '整理了本周进展',
      tags: ['复盘'],
      date: '2026-11-20',
    },
  ]);
  page.view.query.value = '不存在的手记';

  const emptyState = findEmptyState(page.render());
  assert.ok(emptyState);
  assert.equal(emptyState.props.title, '没有匹配的手记');
  assert.equal(emptyState.props.action, '清除筛选');
  emptyState.props.onAction();
  assert.equal(page.view.query.value, '');
  assert.equal(page.view.filtered.value.length, 1);
});

test('work journal photo previews are keyboard-operable labeled buttons', () => {
  const page = compilePage('../src/pages/work/index.vue', 'work', [
    {
      id: 'work-1',
      title: '项目复盘',
      content: '',
      tags: [],
      date: '2026-11-20',
      assets: [{ id: 'asset-1', url: '/photo.webp' }],
    },
  ]);
  const preview = findNode(
    page.render(),
    (node) =>
      (node.type === 'button' || node.type?.name === 'button') &&
      String(node.props?.class || '').includes('photo-preview'),
  );
  assert.ok(preview, JSON.stringify(debugTree(page.render())));
  assert.equal(preview.props['aria-label'], '预览项目复盘照片 1');
  assert.equal(typeof preview.props.onClick, 'function');
  preview.props.onClick();
  assert.deepEqual(page.previewCalls, [
    { assets: [{ id: 'asset-1', url: '/photo.webp' }], index: 0 },
  ]);
});

test('mini-program search inputs expose readable labels on every searchable page', () => {
  const cases = [
    ['baby', '../src/pages/baby/index.vue', '搜索成长记录'],
    ['menu', '../src/pages/menu/index.vue', '搜索想吃的'],
    ['memories', '../src/pages/memories/index.vue', '搜索标题或标签'],
    ['pregnancy', '../src/pages/pregnancy/index.vue', '搜索标题或记录内容'],
    ['wishes', '../src/pages/wishes/index.vue', '搜索你们想做的事'],
    ['work', '../src/pages/work/index.vue', '搜索标题、内容或标签'],
  ] as const;

  for (const [kind, path, label] of cases) {
    const page = compilePage(path, kind, []);
    const searchInput = findNode(
      page.render(),
      (node) => node.type === 'input' && node.props?.class === 'search',
    );
    assert.equal(searchInput?.props?.['aria-label'], label, kind + ' search label');
  }
});
