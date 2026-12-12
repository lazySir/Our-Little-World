<template>
  <view class="page" :class="`theme-${session.theme}`">
    <PageHeading
      eyebrow="LITTLE HOUSEHOLD BOOK"
      title="共同账本"
      description="一起把日子过明白，每一笔都有自己的小去处。"
      symbol="¥"
    />
    <view class="toolbar">
      <picker mode="date" fields="month" :value="month" @change="selectMonth($event.detail.value)">
        <view class="chip">{{ month || '选择月份' }} ▾</view>
      </picker>
      <button v-if="!isCurrentMonth" class="text-action ui-reset month-reset" @click="resetMonth">
        回到本月
      </button>
      <view class="grow" />
      <wd-button size="small" @click="openNew">＋ 记一笔</wd-button>
    </view>
    <view v-if="error" class="error-box">
      <view>{{ error }}</view>
      <wd-button class="retry-button" size="small" plain @click="load">重新加载</wd-button>
    </view>
    <view v-if="loading && !hasLoaded" class="loading">账本打开中…</view>
    <view v-else-if="loading" class="meta" role="status">正在更新账本…</view>
    <template v-if="hasLoaded">
      <view class="section-head overview-heading">
        <view class="section-title">{{ monthLabel }} · 整月概览</view>
      </view>
      <view class="scope-note">以下概览与分类统计包含所选整月记录，不受明细筛选影响。</view>
      <view class="stat-grid">
        <view class="stat">
          <view class="stat-label">整月收入</view>
          <view class="stat-value amount-income">{{ money(summary.income) }}</view>
        </view>
        <view class="stat">
          <view class="stat-label">整月支出</view>
          <view class="stat-value amount-expense">{{ money(summary.expense) }}</view>
        </view>
        <view class="stat">
          <view class="stat-label">整月结余</view>
          <view class="stat-value">{{ money(summary.income - summary.expense) }}</view>
        </view>
      </view>
      <view class="expense-insight">{{ expenseHint }}</view>
      <view class="section-head">
        <view class="section-title">支出去哪里了</view>
      </view>
      <view class="card">
        <view v-for="item in categoryStats" :key="item.name" style="margin-bottom: 22rpx">
          <view class="between">
            <view class="small">{{ item.name }}</view>
            <view class="muted">{{ money(item.total) }} · {{ item.percent }}%</view>
          </view>
          <view class="progress-track">
            <view class="progress-bar" :style="{ width: item.percent + '%' }" />
          </view>
        </view>
        <view v-if="!categoryStats.length" class="no-data">所选月份还没有支出</view>
      </view>
      <view class="section-head">
        <view class="section-title">截至 {{ monthLabel }} 的六个月</view>
      </view>
      <view class="card">
        <view v-for="point in trend" :key="point.month" class="between mini-card">
          <view class="small">{{ point.month }}</view>
          <view class="muted">
            <text class="amount-income">＋{{ money(point.income) }}</text> /
            <text class="amount-expense">−{{ money(point.expense) }}</text>
          </view>
        </view>
      </view>
      <view class="section-head">
        <view class="section-title">账目明细</view>
        <button v-if="hasFilter" class="text-action ui-reset detail-reset" @click="clearFilters">
          清除筛选
        </button>
      </view>
      <input
        class="search"
        v-model="query"
        aria-label="搜索分类、备注或付款人"
        placeholder="搜索分类、备注或付款人"
      />
      <view class="chips">
        <button
          v-for="option in filters"
          :key="option.value"
          class="chip ui-reset"
          :class="{ active: filter === option.value }"
          :aria-label="`${option.label}，${filter === option.value ? '已选中' : '切换筛选'}`"
          :aria-pressed="filter === option.value"
          @click="filter = option.value"
        >
          {{ option.label }}
        </button>
      </view>
      <view class="matching-summary" role="status" aria-live="polite">
        <view class="strong">匹配 {{ matchingSummary.count }} 笔</view>
        <view
          >收入 {{ money(matchingSummary.income) }} · 支出
          {{ money(matchingSummary.expense) }}</view
        >
        <view class="scope-note">仅下方明细受关键词与收支条件影响，清除筛选会保留所选月份。</view>
      </view>
      <view v-for="item in filtered" :key="item.id" class="card">
        <view class="between">
          <view>
            <view class="card-title">{{ item.category }}</view>
            <view class="meta">{{ item.date }} · {{ item.payer || '我们' }}</view>
          </view>
          <view
            :class="item.type === 'income' ? 'amount-income' : 'amount-expense'"
            class="section-title"
            >{{ item.type === 'income' ? '+' : '−' }}{{ money(item.amountCents) }}</view
          >
        </view>
        <view v-if="item.note" class="card-text">{{ item.note }}</view>
        <view class="actions ledger-actions">
          <button
            class="text-action ui-reset"
            :aria-label="`编辑 ${item.date} ${item.category}账目`"
            @click="edit(item)"
          >
            编辑
          </button>
          <button
            class="text-action delete ui-reset"
            :aria-label="`删除 ${item.date} ${item.category}账目`"
            @click="remove(item)"
          >
            删除
          </button>
        </view>
      </view>
      <EmptyState
        v-if="hasLoaded && !loading && !filtered.length"
        symbol="¥"
        :title="hasFilter ? '没有匹配的账本记录' : '这一页账本还是空的'"
        :description="
          hasFilter
            ? '试试其他关键词或收支类型；清除筛选会保留所选月份。'
            : '所选月份还没有记录，可以切换月份，或记下新的一笔。'
        "
        :action="hasFilter ? '清除筛选' : '记第一笔'"
        @action="hasFilter ? clearFilters() : openNew()"
      />
    </template>
    <EditorSheet
      v-model="editor"
      :title="editing ? '编辑这一笔' : '记下一笔日常'"
      :saving="saving"
      :error="formError"
      @save="saveForm"
    >
      <FormField
        v-model="form.type"
        label="收入还是支出"
        kind="select"
        :options="filters.slice(1)"
      />
      <FormField v-model="amount" label="金额（元）" required kind="number" placeholder="0.00" />
      <FormField v-model="form.category" label="分类" required placeholder="餐饮、交通、工资……" />
      <FormField v-model="form.date" label="日期" required kind="date" />
      <FormField v-model="form.payer" label="谁付的 / 谁收到的" placeholder="我们或某个人的昵称" />
      <FormField
        v-model="form.note"
        label="备注"
        kind="textarea"
        placeholder="给这一笔加一点细节"
      />
    </EditorSheet>
  </view>
</template>
<script setup lang="ts">
import { ref, computed, reactive, watch } from 'vue';
import PageHeading from '../../components/PageHeading.vue';
import EmptyState from '../../components/EmptyState.vue';
import EditorSheet from '../../components/EditorSheet.vue';
import FormField from '../../components/FormField.vue';
import { useResource } from '../../lib/useResource';
import { serverBusinessDate, today, money, centsFromInput } from '../../lib/domain';
const { session, items, hasLoaded, loading, error, saving, editor, formError, load, save, remove } =
    useResource('ledger', { syncBusinessDate: true }),
  month = ref(today().slice(0, 7)),
  filter = ref('all'),
  query = ref(''),
  editing = ref(null),
  amount = ref('');
const filters = [
    { value: 'all', label: '全部' },
    { value: 'expense', label: '支出' },
    { value: 'income', label: '收入' },
  ],
  form = reactive({ type: 'expense', category: '餐饮', date: today(), payer: '', note: '' });
const monthSelected = ref(false);
watch(serverBusinessDate, (value) => {
  if (value && !monthSelected.value) month.value = value.slice(0, 7);
});
function selectMonth(value: string) {
  monthSelected.value = true;
  month.value = value;
}
function clearFilters() {
  filter.value = 'all';
  query.value = '';
}
function resetMonth() {
  monthSelected.value = false;
  month.value = today().slice(0, 7);
}
const monthLabel = computed(
    () => `${month.value.slice(0, 4)} 年 ${Number(month.value.slice(5, 7))} 月`,
  ),
  isCurrentMonth = computed(() => month.value === today().slice(0, 7)),
  normalizedQuery = computed(() => query.value.trim().toLowerCase()),
  monthly = computed(() => items.value.filter((x) => x.date?.startsWith(month.value))),
  hasFilter = computed(() => filter.value !== 'all' || !!normalizedQuery.value),
  filtered = computed(() =>
    monthly.value
      .filter(
        (x) =>
          (filter.value === 'all' || x.type === filter.value) &&
          `${x.category} ${x.note || ''} ${x.payer || ''}`
            .toLowerCase()
            .includes(normalizedQuery.value),
      )
      .sort((a, b) => b.date.localeCompare(a.date)),
  ),
  summary = computed(() =>
    monthly.value.reduce(
      (s, x) => {
        s[x.type] += x.amountCents;
        return s;
      },
      { income: 0, expense: 0 },
    ),
  ),
  matchingSummary = computed(() =>
    filtered.value.reduce(
      (s, x) => {
        s[x.type] += x.amountCents;
        return s;
      },
      { count: filtered.value.length, income: 0, expense: 0 },
    ),
  ),
  categoryStats = computed(() => {
    const groups: Record<string, number> = {};
    monthly.value
      .filter((x) => x.type === 'expense')
      .forEach((x) => (groups[x.category] = (groups[x.category] || 0) + x.amountCents));
    return Object.entries(groups)
      .map(([name, total]) => ({
        name,
        total,
        percent: Math.round((total / (summary.value.expense || 1)) * 100),
      }))
      .sort((a, b) => b.total - a.total);
  }),
  expenseHint = computed(() => {
    const top = categoryStats.value[0];
    if (!top) return '所选月份暂无支出记录，暂不能比较分类。';
    const leaders = categoryStats.value.filter((item) => item.total === top.total);
    if (leaders.length > 1)
      return `支出并列最多：${leaders.map((item) => item.name).join('、')} · 各 ${money(top.total)}`;
    return `支出最多：${top.name} · ${money(top.total)}，占整月支出 ${top.percent}%`;
  }),
  trend = computed(() =>
    Array.from({ length: 6 }, (_, i) => {
      const date = new Date(
          Number(month.value.slice(0, 4)),
          Number(month.value.slice(5, 7)) - 1 - (5 - i),
          1,
        ),
        key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
      const records = items.value.filter((x) => x.date.startsWith(key));
      return {
        month: key,
        income: records.filter((x) => x.type === 'income').reduce((s, x) => s + x.amountCents, 0),
        expense: records.filter((x) => x.type === 'expense').reduce((s, x) => s + x.amountCents, 0),
      };
    }),
  );
function openNew() {
  editing.value = null;
  amount.value = '';
  Object.assign(form, {
    type: 'expense',
    category: '餐饮',
    date: today(),
    payer: session.user?.nickname || '',
    note: '',
  });
  editor.value = true;
}
function edit(item) {
  editing.value = item;
  amount.value = String(item.amountCents / 100);
  Object.assign(form, {
    type: item.type,
    category: item.category,
    date: item.date,
    payer: item.payer,
    note: item.note,
  });
  editor.value = true;
}
async function saveForm() {
  try {
    const amountCents = centsFromInput(amount.value);
    if (amountCents <= 0) throw Error('金额要大于 0');
    if (!form.category.trim()) throw Error('请写一个分类');
    const id = editing.value?.id;
    const savedMonth = form.date.slice(0, 7);
    const saved = await save({ ...form, amountCents }, id);
    if (saved && !id) {
      selectMonth(savedMonth);
      clearFilters();
    }
  } catch (e) {
    formError.value = e.message;
  }
}
</script>
<style scoped lang="scss">
.toolbar {
  flex-wrap: wrap;
}
.overview-heading {
  margin-bottom: 10rpx;
}
.scope-note {
  color: #756956;
  font-size: 24rpx;
  line-height: 1.8;
  overflow-wrap: anywhere;
}
.expense-insight {
  margin-top: 22rpx;
  padding: 20rpx 24rpx;
  border-radius: 20rpx;
  background: var(--soft);
  color: #655846;
  font-size: 26rpx;
  line-height: 1.8;
  overflow-wrap: anywhere;
}
.matching-summary {
  margin: 20rpx 0;
  padding: 24rpx;
  border: 2rpx solid #e8ddcd;
  border-radius: 22rpx;
  background: #fffdf8;
  color: #655846;
  font-size: 26rpx;
  line-height: 1.8;
}
.ledger-actions button.text-action.ui-reset,
button.month-reset.ui-reset,
button.detail-reset.ui-reset {
  min-width: 44px;
  min-height: 44px;
  padding: 8px 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.ledger-actions button.text-action.ui-reset {
  border: 2rpx solid #e8ddcd;
  border-radius: 16rpx;
}
</style>
