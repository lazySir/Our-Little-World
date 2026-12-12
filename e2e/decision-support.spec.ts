import { test, expect, type APIRequestContext } from '@playwright/test';
import { resolve } from 'node:path';
import { readE2ESetupToken } from './setup-token.mts';

const api = 'http://127.0.0.1:3001/api';
async function fixture(request: APIRequestContext) {
  const { initialized } = await (await request.get(api + '/auth/status')).json();
  const auth = await request.post(api + (initialized ? '/auth/login' : '/auth/setup'), {
    data: {
      setupToken: initialized ? undefined : await readE2ESetupToken(),
      username: 'web_owner',
      password: 'little-world-e2e-123',
      nickname: '小林',
      spaceName: '小林与小禾的小世界',
      startDate: '2024-02-29',
    },
  });
  expect(auth.ok(), await auth.text()).toBeTruthy();
  const { token } = await auth.json();
  const headers = { Authorization: `Bearer ${token}` };
  const dashboard = await (await request.get(api + '/dashboard', { headers })).json();
  const created: string[] = [];
  async function add(resource: string, data: any) {
    const response = await request.post(api + resource, { headers, data });
    expect(response.ok(), await response.text()).toBeTruthy();
    const value = await response.json();
    created.push(resource + '/' + value.id);
    return value;
  }
  return {
    token,
    headers,
    date: dashboard.date,
    add,
    async cleanup() {
      for (const resource of created.reverse()) {
        const response = await request.delete(api + resource, { headers });
        expect(response.ok(), await response.text()).toBeTruthy();
      }
    },
  };
}

for (const width of [1440, 375]) {
  test(`decision support keeps actions, meal choices and historical ledger clear at ${width}px`, async ({
    page,
    request,
  }) => {
    const f = await fixture(request);
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: width === 375 ? 812 : 1050 });
    await page.addInitScript((token) => localStorage.setItem('little-world-token', token), f.token);
    try {
      const wish = await f.add('/wishes', {
        title: '一起做一顿晚餐',
        description: '先从一道拿手菜开始',
        category: 'food',
        status: 'todo',
        targetDate: f.date,
      });
      for (let index = 1; index <= 5; index++) {
        await f.add('/wishes', {
          title: '较新的未安排愿望 ' + index,
          category: 'life',
          status: 'todo',
        });
      }
      await page.goto('/');
      const actions = page.locator('.home-actions');
      if (width === 375) {
        await actions.screenshot({
          path: resolve(process.cwd(), 'docs/images/readme/guide/home-actions-due-wish.png'),
        });
      }
      await expect(actions.getByRole('link', { name: /一起做一顿晚餐/ })).toHaveAttribute(
        'href',
        '/wishes?record=' + wish.id,
      );
      await actions.getByRole('button', { name: /留一句今天的心情/ }).click();
      await expect(page.getByRole('textbox', { name: '今天的心情备注' })).toBeFocused();
      await actions.getByRole('link', { name: /一起做一顿晚餐/ }).click();
      await expect.poll(() => new URL(page.url()).searchParams.get('record')).toBe(wish.id);
      await expect(page.locator('.card-grid article')).toHaveCount(1);
      await expect(page.getByRole('heading', { name: wish.title, exact: true })).toBeVisible();

      const dish = await f.add('/menu', {
        name: '迭代晚餐·番茄牛腩',
        category: 'dish',
        description: '慢炖入味，配一碗米饭',
        priceCents: 4800,
        favorite: true,
      });
      const tea = await f.add('/menu', {
        name: '迭代晚餐·热茶',
        category: 'drink',
        description: '价格稍后补上',
        priceCents: 0,
        favorite: false,
      });
      await page.goto('/meals');
      const search = page.getByRole('textbox', { name: '搜索菜品、饮品或餐厅' });
      await search.fill('  迭代晚餐  ');
      await page.getByRole('button', { name: '帮我选一道', exact: true }).click();
      const suggestion = page.locator('.meal-suggestion');
      await expect(suggestion).toContainText('随机候选');
      const previous = await suggestion.locator('h4').textContent();
      await expect(page.locator('.meal-basket')).toHaveCount(0);
      await page.getByRole('button', { name: '换一道', exact: true }).click();
      await expect(suggestion.locator('h4')).not.toHaveText(previous!);
      await search.fill(dish.name);
      await expect(suggestion).toHaveCount(0);
      await page
        .locator('.card-grid article')
        .getByRole('button', { name: '加入购物篮', exact: true })
        .click();
      await search.fill(tea.name);
      await page
        .locator('.card-grid article')
        .getByRole('button', { name: '加入购物篮', exact: true })
        .click();
      const basket = page.getByRole('complementary', { name: '已选购物篮' });
      await expect(basket).toContainText('已选 2 份 · 2 项');
      await expect(basket).toContainText('48.00');
      await expect(basket).toContainText('1 项未填价格');
      const persistedCart = await page.evaluate(() => {
        const keys = Object.keys(localStorage).filter((key) =>
          key.startsWith('little-world-meal-cart:v1:'),
        );
        return keys.map((key) => ({ key, value: localStorage.getItem(key) }));
      });
      expect(persistedCart).toHaveLength(1);
      expect(JSON.parse(persistedCart[0].value!)).toEqual({ [dish.id]: 1, [tea.id]: 1 });
      expect(persistedCart[0].value).not.toMatch(/token|note|price|name/i);
      await page.reload();
      await page.locator('.el-skeleton').waitFor({ state: 'hidden' });
      const restoredBasket = page.getByRole('complementary', { name: '已选购物篮' });
      await expect(restoredBasket).toContainText('已选 2 份 · 2 项');
      await expect(restoredBasket).toContainText('48.00');
      await search.fill('一定没有这道菜');
      await expect(page.getByRole('heading', { name: '没有找到匹配的美味' })).toBeVisible();
      await page.getByRole('button', { name: '查看全部收藏', exact: true }).click();
      await expect(search).toHaveValue('');
      await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
      if (width === 375) {
        await expect(basket).toBeInViewport();
        await page.screenshot({
          path: resolve(process.cwd(), 'docs/images/readme/guide/meal-cart-restored-web.png'),
        });
      } else await basket.scrollIntoViewIfNeeded();
      await basket.getByRole('button', { name: '查看购物篮', exact: true }).click();
      const dialog = page.locator('.el-dialog:visible');
      await expect(dialog).toContainText('合计仅包含已填价格的项目');
      const plus = dialog.getByRole('button', { name: '增加' + dish.name + '份数' });
      const box = await plus.boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
      await plus.click();
      await expect(dialog.locator('.order-total')).toContainText('96.00');
      await dialog.getByRole('button', { name: '再选选', exact: true }).click();

      await f.add('/ledger', {
        type: 'income',
        amountCents: 100000,
        category: '工资',
        date: '2020-03-01',
        payer: '小林',
        note: '迭代收入',
      });
      await f.add('/ledger', {
        type: 'expense',
        amountCents: 7200,
        category: '餐饮',
        date: '2020-03-02',
        payer: '共同账户',
        note: '迭代晚餐',
      });
      await page.goto('/ledger');
      const month = page.locator('.ledger-month input');
      await month.fill('2020 年 03 月');
      await month.press('Enter');
      await month.press('Tab');
      await expect(page.locator('.ledger-scope')).toContainText('2020 年 3 月 · 整月概览，共 2 笔');
      await expect(page.locator('.ledger-insight')).toContainText('餐饮');
      await page.getByRole('textbox', { name: '搜索账本明细' }).fill('迭代晚餐');
      await expect(page.locator('.ledger-matches')).toContainText('1 笔匹配记录');
      await expect(page.locator('.ledger-matches')).toContainText('匹配收入 ¥ 0.00 · 支出 ¥ 72.00');
      await expect(page.locator('.ledger-stats')).toContainText('1,000.00');
      await page.getByRole('button', { name: '清除筛选', exact: true }).click();
      await expect(month).toHaveValue('2020 年 03 月');
      await expect(page.locator('.ledger-row')).toHaveCount(2);
      await page.locator('.chart-data summary').first().click();
      await expect(page.locator('.chart-data').first()).toContainText('餐饮：¥ 72.00');
      if (width === 375) {
        const edit = await page
          .getByRole('button', { name: '编辑账目', exact: true })
          .first()
          .boundingBox();
        expect(edit!.width).toBeGreaterThanOrEqual(44);
        expect(edit!.height).toBeGreaterThanOrEqual(44);
      }
      await expect
        .poll(() =>
          page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth)),
        )
        .toBe(0);
      await page.getByRole('button', { name: '回到本月', exact: true }).click();
      await expect(month).toHaveValue(f.date.slice(0, 4) + ' 年 ' + f.date.slice(5, 7) + ' 月');
      expect(errors).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });
}
