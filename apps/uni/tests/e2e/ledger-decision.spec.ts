import { test, expect, type Locator, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { readE2ESetupToken } from '../../../../e2e/setup-token.mts';

const api = 'http://127.0.0.1:3002/api';
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const images = resolve(root, 'docs/images/readme');
const sharp = createRequire(import.meta.url)('sharp');
const field = (box: Locator, label: string) =>
  box
    .locator('.form-field')
    .filter({ has: box.page().locator('.form-label').filter({ hasText: label }) })
    .first();
const fill = (box: Locator, label: string, value: string) =>
  field(box, label).locator('input,textarea').first().fill(value);
async function press(box: Page | Locator, text: string) {
  const buttons = box.locator('uni-button').filter({ hasText: text });
  await (
    (await buttons.count()) ? buttons.last() : box.getByText(text, { exact: true }).last()
  ).click();
}
async function signIn(page: Page) {
  await page.goto('/#/pages/auth/index');
  const auth = page.locator('.auth-page');
  await expect(page.locator('.title')).toHaveText('欢迎来到我们的小世界');
  if (!(await field(auth, '小世界服务地址').isVisible()))
    await page.locator('.auth-bottom').filter({ hasText: '连接设置' }).click();
  await fill(auth, '小世界服务地址', api);
  const checking = page.waitForResponse(`${api}/auth/status`);
  await press(page, '保存地址并检查连接');
  const status = await checking;
  expect(status.ok(), await status.text()).toBeTruthy();
  const { initialized } = await status.json();
  await fill(page.locator('.auth-form'), '登录账号', 'uni_h5_owner');
  await fill(page.locator('.auth-form'), '密码', 'uni-private-test-123');
  if (!initialized) {
    await fill(page.locator('.auth-form'), '怎么称呼你', '小林');
    await fill(page.locator('.auth-form'), '首次创建验证码', await readE2ESetupToken());
    await fill(page.locator('.auth-form'), '我们的小世界叫做', '账本体验演示小屋');
  }
  const signingIn = page.waitForResponse(`${api}/auth/${initialized ? 'login' : 'setup'}`);
  await press(page, initialized ? '回家啦' : '创建我们的小世界');
  const response = await signingIn;
  expect(response.ok(), await response.text()).toBeTruthy();
  await expect(page.locator('.title')).toHaveText('今天，也在好好生活');
  return { Authorization: `Bearer ${(await response.json()).token}` };
}
const frames = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  );
async function previousMonth(page: Page, month: string, expected: string) {
  await page.locator('.toolbar uni-picker').click();
  const picker = page.locator('.uni-picker-custom.uni-picker-toggle');
  await expect(picker).toBeVisible();
  const columns = picker.locator('uni-picker-view-column');
  if (month.endsWith('-01')) {
    await columns.nth(0).hover();
    await page.mouse.wheel(0, -40);
    await frames(page);
    await columns.nth(1).hover();
    for (let i = 0; i < 11; i++) {
      await page.mouse.wheel(0, 40);
      await frames(page);
    }
  } else {
    await columns.nth(1).hover();
    await page.mouse.wheel(0, -40);
    await frames(page);
  }
  await picker.locator('.uni-picker-action-confirm').click();
  await expect(page.locator('.toolbar uni-picker .chip')).toContainText(expected);
}
async function saveLabeledScreenshot(page: Page, path: string, title: string) {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => window.scrollTo(0, 0));
  await frames(page);
  const screenshot = await page.screenshot({ fullPage: true, animations: 'disabled' });
  const { width = 390, height = 844 } = await sharp(screenshot).metadata();
  const caption = Buffer.from(
    `<svg width="${width}" height="104" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" fill="#f5efe4"/><text x="20" y="30" font-family="Microsoft YaHei, sans-serif" font-size="17" font-weight="bold" fill="#514638">${title}</text><text x="20" y="59" font-family="Microsoft YaHei, sans-serif" font-size="14" fill="#756956">uni-app · H5 浏览器预览</text><text x="20" y="83" font-family="Microsoft YaHei, sans-serif" font-size="13" fill="#756956">隔离演示数据 · 390px 手机布局</text></svg>`,
  );
  await mkdir(resolve(images, 'guide'), { recursive: true });
  await sharp({ create: { width, height: height + 104, channels: 3, background: '#f5efe4' } })
    .composite([
      { input: caption, top: 0, left: 0 },
      { input: screenshot, top: 104, left: 0 },
    ])
    .png()
    .toFile(path);
}

test.use({ locale: 'zh-CN' });
test('uni H5 ledger preserves month context and explains whole-month and matched totals', async ({
  page,
  request,
}) => {
  test.setTimeout(180000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const headers = await signIn(page);
  const businessDate = (await (await request.get(`${api}/business-date`)).json()).date as string;
  const currentMonth = businessDate.slice(0, 7);
  const date = new Date(`${currentMonth}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() - 1);
  const historicalMonth = date.toISOString().slice(0, 7);
  const label = `${historicalMonth.slice(0, 4)} 年 ${Number(historicalMonth.slice(5, 7))} 月`;
  const records = [
    {
      type: 'income',
      amountCents: 1000000,
      category: '工资',
      date: `${historicalMonth}-01`,
      payer: '我们',
      note: '共同生活基金',
    },
    {
      type: 'expense',
      amountCents: 480000,
      category: '住房',
      date: `${historicalMonth}-02`,
      payer: '小林',
      note: '小家的房租',
    },
    {
      type: 'expense',
      amountCents: 12000,
      category: '餐饮',
      date: `${historicalMonth}-05`,
      payer: '小禾',
      note: '周末一起吃晚餐',
    },
    {
      type: 'expense',
      amountCents: 6000,
      category: '餐饮',
      date: businessDate,
      payer: '小禾',
      note: '今日热乎乎的晚餐',
    },
  ];
  const created: string[] = [];
  try {
    for (const body of records) {
      const response = await request.post(`${api}/ledger`, { headers, data: body });
      expect(response.ok(), await response.text()).toBeTruthy();
      created.push((await response.json()).id);
    }
    await page.goto('/#/pages/ledger/index');
    await expect(page.locator('.title')).toHaveText('共同账本');
    await expect(page.locator('.loading')).toHaveCount(0);
    await previousMonth(page, currentMonth, historicalMonth);
    await expect(page.getByText(`${label} · 整月概览`, { exact: true })).toBeVisible();
    await expect(page.locator('.expense-insight')).toHaveText(
      '支出最多：住房 · ¥4,800.00，占整月支出 98%',
    );
    await expect(page.locator('.stat-grid .stat-value')).toHaveText([
      '¥10,000.00',
      '¥4,920.00',
      '¥5,080.00',
    ]);
    const query = page.locator('.search input');
    await query.fill('餐饮');
    await page.getByText('支出', { exact: true }).click();
    await expect(page.locator('.matching-summary')).toContainText('匹配 1 笔');
    await expect(page.locator('.matching-summary')).toContainText('收入 ¥0.00 · 支出 ¥120.00');
    await expect(page.locator('.stat-grid .stat-value')).toHaveText([
      '¥10,000.00',
      '¥4,920.00',
      '¥5,080.00',
    ]);
    await expect(page.getByText('周末一起吃晚餐', { exact: true })).toBeVisible();
    await expect(page.locator('.ledger-actions uni-button')).toHaveCount(2);
    for (const button of await page.locator('.ledger-actions uni-button').all()) {
      const box = await button.boundingBox();
      expect(box).toBeTruthy();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await saveLabeledScreenshot(
      page,
      resolve(images, 'guide/uni-ledger-scope.png'),
      '整月概览与筛选明细，各有范围',
    );
    await query.fill('没有这条账目');
    await expect(page.getByText('没有匹配的账本记录', { exact: true })).toBeVisible();
    await expect(page.locator('.matching-summary')).toContainText('匹配 0 笔');
    await saveLabeledScreenshot(
      page,
      resolve(images, 'wechat-ledger-filter-empty.png'),
      '清除筛选，保留正在查看的月份',
    );
    await press(page.locator('.empty'), '清除筛选');
    await expect(query).toHaveValue('');
    await expect(page.locator('.toolbar uni-picker .chip')).toContainText(historicalMonth);
    await expect(page.locator('.matching-summary')).toContainText('匹配 3 笔');
    await query.fill('餐饮');
    await page.getByText('支出', { exact: true }).click();
    await page.locator('.month-reset').click();
    await expect(page.locator('.toolbar uni-picker .chip')).toContainText(currentMonth);
    await expect(query).toHaveValue('餐饮');
    await expect(page.getByText('支出', { exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('今日热乎乎的晚餐', { exact: true })).toBeVisible();
    await previousMonth(page, currentMonth, historicalMonth);
    await query.fill('原来没有的账目');
    await page.getByText('收入', { exact: true }).click();
    await press(page.locator('.toolbar'), '记一笔');
    const sheet = page.locator('.sheet:visible');
    await expect(sheet).toBeVisible();
    await fill(sheet, '金额（元）', '23.50');
    await fill(sheet, '备注', '新记的晚餐，保存后直接可见');
    const creating = page.waitForResponse(
      (response) => response.url() === `${api}/ledger` && response.request().method() === 'POST',
    );
    await press(sheet, '保存这一刻');
    const createdResponse = await creating;
    expect(createdResponse.ok(), await createdResponse.text()).toBeTruthy();
    created.push((await createdResponse.json()).id);
    await expect(sheet).toHaveCount(0);
    await expect(page.locator('.toolbar uni-picker .chip')).toContainText(currentMonth);
    await expect(query).toHaveValue('');
    await expect(page.getByText('全部', { exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(
      page.locator('.card-text').filter({ hasText: '新记的晚餐，保存后直接可见' }),
    ).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    expect(errors).toEqual([]);
  } finally {
    for (const id of created) {
      const response = await request.delete(`${api}/ledger/${id}`, { headers });
      expect(response.ok(), await response.text()).toBeTruthy();
    }
  }
});
