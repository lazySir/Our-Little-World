import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parse, compileScript } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as domain from '../src/domain.ts';

const require = createRequire(import.meta.url);
function setup() {
  const writes: { body: any; resolve: (value?: any) => void; reject: (error: Error) => void }[] =
    [];
  const records: any[] = [];
  function execute(source: string, dependencies: Record<string, any>) {
    const output = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const module = { exports: {} as any };
    new Function('require', 'module', 'exports', output)(
      (specifier: string) =>
        dependencies[specifier] || (specifier.endsWith('.vue') ? {} : require(specifier)),
      module,
      module.exports,
    );
    return module.exports;
  }
  const dependencies = {
    vue: { ...require('vue'), onMounted() {} },
    'element-plus': { ElMessage: { success() {}, error() {}, warning() {} }, ElMessageBox: {} },
  };
  const resource = execute(
    readFileSync(new URL('../src/composables/resource.ts', import.meta.url), 'utf8'),
    {
      ...dependencies,
      '../api': {
        api: {
          get: async () => records.map((record) => ({ ...record })),
          post: (_path: string, body: any) =>
            new Promise((resolve, reject) => writes.push({ body, resolve, reject })).then(
              (record: any) => {
                const saved = { ...body, ...record };
                records.push(saved);
                return saved;
              },
            ),
          patch: (_path: string, body: any) =>
            new Promise((resolve, reject) => writes.push({ body, resolve, reject })),
        },
      },
    },
  );
  const filename = fileURLToPath(new URL('../src/pages/LedgerPage.vue', import.meta.url));
  const descriptor = parse(readFileSync(filename, 'utf8'), { filename }).descriptor;
  const component = execute(compileScript(descriptor, { id: 'ledger-test' }).content, {
    ...dependencies,
    '../composables/resource': resource,
    '../stores/session': { useSession: () => ({ user: { nickname: '我' } }) },
    '../domain': domain,
  }).default;
  const view = component.setup({}, { expose() {} });
  view.edit();
  view.form.amount = '18.50';
  view.form.note = '第一笔';
  return { view, writes };
}

test('a pending ledger save cannot submit the same money twice', async () => {
  const s = setup();
  const first = s.view.submit();
  const second = s.view.submit();
  const count = s.writes.length;
  for (const write of s.writes) write.resolve({ id: 'saved' });
  await Promise.all([first, second]);
  assert.equal(count, 1);
  assert.equal(s.writes[0].body.amountCents, 1850);
});

test('a pending ledger save cannot replace its form with another record', async () => {
  const s = setup();
  const pending = s.view.submit();
  s.view.edit({
    id: 'another',
    type: 'income',
    amountCents: 9900,
    date: '2026-11-17',
    note: '另一本草稿',
  });
  const state = {
    amount: s.view.form.amount,
    note: s.view.form.note,
    editing: s.view.editing.value,
  };
  s.writes[0].resolve({ id: 'saved' });
  await pending;
  assert.deepEqual(state, { amount: '18.50', note: '第一笔', editing: null });
});

test('a failed ledger save retains the draft and allows a successful retry', async () => {
  const s = setup();
  const pending = s.view.submit();
  s.writes[0].reject(new Error('暂时无法记账'));
  await pending;
  assert.equal(s.view.saving.value, false);
  assert.equal(s.view.dialog.value, true);
  assert.equal(s.view.form.amount, '18.50');
  assert.equal(s.view.form.note, '第一笔');
  const retry = s.view.submit();
  assert.equal(s.writes.length, 2);
  s.writes[1].resolve({ id: 'saved' });
  await retry;
  assert.equal(s.view.dialog.value, false);
});

test('clearing ledger conditions preserves a historical month and returning to this month is explicit', () => {
  const s = setup();
  const month = s.view.month.value;
  s.view.items.value.push({
    id: 'coffee',
    type: 'expense',
    amountCents: 580,
    category: '咖啡',
    date: `${month}-10`,
    note: '拿铁',
    payer: '我',
  });
  s.view.query.value = '  咖啡  ';
  assert.deepEqual(
    s.view.filtered.value.map((item: any) => item.id),
    ['coffee'],
  );

  s.view.month.value = '2020-01';
  s.view.type.value = 'income';
  s.view.query.value = '  NO MATCH  ';

  assert.equal(s.view.hasFilter.value, true);
  s.view.clearFilters();
  assert.equal(s.view.type.value, 'all');
  assert.equal(s.view.query.value, '');
  assert.equal(s.view.month.value, '2020-01');
  assert.equal(s.view.hasFilter.value, false);
  s.view.returnToCurrentMonth();
  assert.equal(s.view.month.value, month);
  const filename = fileURLToPath(new URL('../src/pages/LedgerPage.vue', import.meta.url));
  const template = parse(readFileSync(filename, 'utf8'), { filename }).descriptor.template!.content;
  const emptyState = template.slice(
    template.indexOf('<EmptyState'),
    template.indexOf('/>', template.indexOf('<EmptyState')) + 2,
  );
  assert.ok(emptyState.includes("hasFilter ? '没有匹配的账本记录'"));
  assert.ok(emptyState.includes("hasFilter ? '清除筛选'"));
  assert.match(emptyState, /action-icon/);
});

test('ledger separates the selected whole month from matching subtotals and spending insight', () => {
  const { view } = setup();
  view.month.value = '2026-06';
  view.items.value = [
    {
      id: 'salary',
      type: 'income',
      amountCents: 200000,
      category: '工资',
      date: '2026-06-01',
      note: '',
      payer: '我',
    },
    {
      id: 'dinner',
      type: 'expense',
      amountCents: 6000,
      category: '餐饮',
      date: '2026-06-02',
      note: '晚饭',
      payer: '我',
    },
    {
      id: 'bus',
      type: 'expense',
      amountCents: 4000,
      category: '出行',
      date: '2026-06-03',
      note: '交通',
      payer: '共同账户',
    },
    {
      id: 'other',
      type: 'expense',
      amountCents: 90000,
      category: '餐饮',
      date: '2026-07-02',
      note: '',
      payer: '我',
    },
  ];
  view.type.value = 'expense';
  view.query.value = '  晚饭  ';
  assert.equal(view.monthLabel.value, '2026 年 6 月');
  assert.equal(view.stats.value.income, 200000);
  assert.equal(view.stats.value.expense, 10000);
  assert.equal(view.matchingStats.value.income, 0);
  assert.equal(view.matchingStats.value.expense, 6000);
  assert.equal(view.matchingStats.value.rows.length, 1);
  assert.deepEqual(view.topExpense.value, { name: '餐饮', value: 6000, percent: 60 });
  view.query.value = '无结果';
  assert.equal(view.matchingStats.value.expense, 0);
  assert.equal(view.stats.value.expense, 10000);
  view.month.value = '2025-01';
  assert.equal(view.topExpense.value, null);
});

test('ledger names every tied largest expense category and scopes an empty month accurately', () => {
  const { view } = setup();
  view.month.value = '2020-03';
  view.items.value = [
    { id: 'food', type: 'expense', amountCents: 1200, category: '餐饮', date: '2020-03-01' },
    { id: 'travel', type: 'expense', amountCents: 1200, category: '出行', date: '2020-03-02' },
    { id: 'other', type: 'expense', amountCents: 600, category: '其他', date: '2020-03-03' },
  ];
  assert.equal(view.expenseHint.value, '支出并列最多：餐饮、出行，各 ¥ 12.00，各占整月支出 40%。');
  view.month.value = '2020-04';
  assert.equal(view.expenseHint.value, '所选月份还没有支出记录，记录后可查看支出分布。');
});

test('a new ledger record moves to its saved month and clears conditions only after success', async () => {
  const s = setup();
  s.view.month.value = '2020-01';
  s.view.type.value = 'income';
  s.view.query.value = '旧筛选';
  s.view.form.date = '2021-02-03';
  const pending = s.view.submit();
  assert.equal(s.view.month.value, '2020-01');
  assert.equal(s.view.query.value, '旧筛选');
  s.writes[0].resolve({ id: 'saved' });
  await pending;
  assert.equal(s.view.month.value, '2021-02');
  assert.equal(s.view.type.value, 'all');
  assert.equal(s.view.query.value, '');
  assert.equal(s.view.dialog.value, false);
  assert.deepEqual(
    s.view.filtered.value.map((record: any) => record.id),
    ['saved'],
  );
});

test('a failed new ledger save preserves the viewed month and matching conditions', async () => {
  const s = setup();
  s.view.month.value = '2020-01';
  s.view.type.value = 'income';
  s.view.query.value = '旧筛选';
  s.view.form.date = '2021-02-03';
  const pending = s.view.submit();
  s.writes[0].reject(new Error('暂时无法记账'));
  await pending;
  assert.equal(s.view.month.value, '2020-01');
  assert.equal(s.view.type.value, 'income');
  assert.equal(s.view.query.value, '旧筛选');
  assert.equal(s.view.form.date, '2021-02-03');
});

test('editing a ledger record across months preserves the viewed month and matching conditions', async () => {
  const s = setup();
  s.view.month.value = '2020-01';
  s.view.type.value = 'expense';
  s.view.query.value = '筛选';
  s.view.edit({
    id: 'existing',
    type: 'expense',
    amountCents: 1850,
    category: '餐饮',
    date: '2020-01-03',
    note: '原记录',
    payer: '我',
  });
  s.view.form.date = '2021-02-03';
  const pending = s.view.submit();
  s.writes[0].resolve({ id: 'existing' });
  await pending;
  assert.equal(s.view.month.value, '2020-01');
  assert.equal(s.view.type.value, 'expense');
  assert.equal(s.view.query.value, '筛选');
});
