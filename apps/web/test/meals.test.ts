import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parse, compileScript } from '@vue/compiler-sfc';
import ts from 'typescript';
import * as domain from '../src/domain.ts';

const require = createRequire(import.meta.url);
function setup(
  options: {
    storage?: Map<string, string>;
    seedCart?: boolean;
    initialLoading?: boolean;
  } = {},
) {
  const vue = require('vue');
  const rice = {
    id: 'rice',
    name: '米饭',
    description: 'Rice bowl',
    category: 'dish',
    favorite: true,
    priceCents: 200,
  };
  const tea = {
    id: 'tea',
    name: '茶',
    description: 'Tea time',
    category: 'drink',
    favorite: false,
    priceCents: 500,
  };
  const writes: { body: any; resolve: (value?: any) => void; reject: (error: Error) => void }[] =
    [];
  const storage = options.storage ?? new Map<string, string>();
  const resourceItems = vue.ref([rice, tea]);
  const resourceLoading = vue.ref(options.initialLoading ?? false);
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  const session = vue.reactive({ user: { id: 'owner' }, space: { id: 'space' } });
  const filename = fileURLToPath(new URL('../src/pages/MealsPage.vue', import.meta.url));
  const descriptor = parse(readFileSync(filename, 'utf8'), { filename }).descriptor;
  const output = ts.transpileModule(compileScript(descriptor, { id: 'meals-test' }).content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} as any };
  const dependencies: Record<string, any> = {
    vue: { ...vue, onMounted() {} },
    'element-plus': { ElMessage: { success() {}, error() {}, warning() {} }, ElMessageBox: {} },
    '../domain': domain,
    '../composables/resource': {
      useResource: () => ({
        items: resourceItems,
        loading: resourceLoading,
        error: vue.ref(''),
      }),
    },
    '../api': {
      getBase: () => '/api',
      api: {
        get: async () => [],
        post: (_path: string, body: any) =>
          new Promise((resolve, reject) => writes.push({ body, resolve, reject })),
      },
    },
    '../stores/session': { useSession: () => session },
  };
  new Function('require', 'module', 'exports', 'localStorage', output)(
    (specifier: string) =>
      dependencies[specifier] || (specifier.endsWith('.vue') ? {} : require(specifier)),
    module,
    module.exports,
    localStorage,
  );
  const view = module.exports.default.setup({}, { expose() {} });
  if (options.seedCart !== false) {
    view.add(rice);
    view.orderNote.value = '第一单';
    view.orderDialog.value = true;
  }
  return { view, writes, rice, tea, storage, session, resourceItems, resourceLoading };
}

test('a pending order cannot change the submitted basket or clear a new selection', async () => {
  const s = setup();
  const pending = s.view.submitOrder();
  s.view.add(s.tea);
  s.view.minus(s.rice);
  const cart = { ...s.view.cart };
  s.writes[0].resolve({ id: 'saved' });
  await pending;
  assert.deepEqual(cart, { rice: 1 });
  assert.deepEqual(s.writes[0].body.items, [{ menuItemId: 'rice', quantity: 1 }]);
  assert.equal(s.view.orderBusy.value, false);
});

test('a failed order retains its basket and note for retry', async () => {
  const s = setup();
  const pending = s.view.submitOrder();
  s.writes[0].reject(new Error('点单暂时中断'));
  await pending;
  assert.equal(s.view.orderBusy.value, false);
  assert.equal(s.view.orderDialog.value, true);
  assert.deepEqual({ ...s.view.cart }, { rice: 1 });
  assert.equal(s.view.orderNote.value, '第一单');
  s.view.add(s.tea);
  const retry = s.view.submitOrder();
  assert.equal(s.writes.length, 2);
  s.writes[1].resolve({ id: 'saved' });
  await retry;
  assert.deepEqual(s.writes[1].body.items, [
    { menuItemId: 'rice', quantity: 1 },
    { menuItemId: 'tea', quantity: 1 },
  ]);
  assert.deepEqual({ ...s.view.cart }, {});
  assert.equal(s.view.orderDialog.value, false);
});

test('meal search trims whitespace, ignores case and can restore an empty filter result', () => {
  const { view } = setup();
  view.query.value = '  RICE  ';
  assert.deepEqual(
    view.filtered.value.map((item: any) => item.id),
    ['rice'],
  );
  view.tab.value = 'drink';
  assert.equal(view.filtered.value.length, 0);
  assert.equal(view.hasFilter.value, true);
  view.clearFilters();
  assert.equal(view.tab.value, 'all');
  assert.equal(view.query.value, '');
  assert.equal(view.hasFilter.value, false);
  assert.equal(view.filtered.value.length, 2);
});

test('meal choice only uses the current result, avoids the last candidate and needs explicit basket action', () => {
  const { view } = setup();
  const before = { ...view.cart };
  view.chooseMeal(() => 0);
  assert.equal(view.suggestion.value.id, 'rice');
  view.chooseMeal(() => 0);
  assert.equal(view.suggestion.value.id, 'tea');
  assert.deepEqual({ ...view.cart }, before);
  view.tab.value = 'dish';
  assert.equal(view.suggestion.value, null);
  view.chooseMeal(() => 0);
  assert.equal(view.suggestion.value.id, 'rice');
  view.chooseMeal(() => 0.9);
  assert.equal(view.suggestion.value.id, 'rice');
  view.add(view.suggestion.value);
  assert.equal(view.cart.rice, 2);
  view.query.value = 'no match';
  view.chooseMeal(() => 0);
  assert.equal(view.suggestion.value, null);
  view.query.value = '';
  assert.equal(view.suggestion.value, null);
  view.clearFilters();
  view.chooseMeal(() => 0);
  view.orderBusy.value = true;
  view.chooseMeal(() => 0);
  assert.equal(view.suggestion.value.id, 'rice');
});

test('basket summary counts portions and distinguishes unpriced items from a complete total', () => {
  const { view, rice, tea } = setup();
  view.add(rice);
  view.add(tea);
  view.items.value.push({
    id: 'soup',
    name: '汤',
    description: '',
    category: 'dish',
    priceCents: 0,
  });
  view.add(view.items.value[2]);
  assert.equal(view.totalQuantity.value, 4);
  assert.equal(view.total.value, 900);
  assert.equal(view.unpricedCount.value, 1);
  view.minus(view.items.value[2]);
  assert.equal(view.totalQuantity.value, 3);
  assert.equal(view.unpricedCount.value, 0);
});

test('meal basket stores only menu ids and quantities under the active account scope', () => {
  const { view, rice, tea, storage } = setup({ seedCart: false });
  view.add(rice);
  view.add(tea);
  view.add(tea);
  const key = 'little-world-meal-cart:v1:%2Fapi:space:owner';
  assert.deepEqual(JSON.parse(storage.get(key)!), { rice: 1, tea: 2 });
  assert.doesNotMatch(storage.get(key)!, /第一单|token|name|price|note/i);

  view.minus(tea);
  assert.deepEqual(JSON.parse(storage.get(key)!), { rice: 1, tea: 1 });
  view.minus(tea);
  assert.deepEqual(JSON.parse(storage.get(key)!), { rice: 1 });
});

test('meal basket restores only valid selections and drops deleted or malformed menu ids', () => {
  const { storage } = setup({ seedCart: false });
  storage.set(
    'little-world-meal-cart:v1:%2Fapi:space:owner',
    JSON.stringify({ rice: 2, 'gone-item': 1, __proto__: 3, tea: 101, malformed: '1' }),
  );
  const restored = setup({ storage, seedCart: false, initialLoading: true });
  restored.resourceLoading.value = false;
  assert.deepEqual({ ...restored.view.cart }, { rice: 2 });
  assert.deepEqual(JSON.parse(storage.get('little-world-meal-cart:v1:%2Fapi:space:owner')!), {
    rice: 2,
  });
});

test('meal basket is isolated by user and space and cleared after a successful order', async () => {
  const { view, writes, rice, storage, session } = setup({ seedCart: false });
  const ownerKey = 'little-world-meal-cart:v1:%2Fapi:space:owner';
  view.add(rice);
  session.user.id = 'partner';
  assert.deepEqual({ ...view.cart }, {});
  assert.deepEqual(JSON.parse(storage.get(ownerKey)!), { rice: 1 });
  view.add(rice);
  const partnerKey = 'little-world-meal-cart:v1:%2Fapi:space:partner';
  assert.deepEqual(JSON.parse(storage.get(partnerKey)!), { rice: 1 });
  const pending = view.submitOrder();
  writes[0].resolve({ id: 'saved' });
  await pending;
  assert.equal(storage.has(partnerKey), false);
});
