<script setup lang="ts">
import { ref, reactive, computed } from 'vue';
import { ElMessage } from 'element-plus';
import { useResource } from '../composables/resource';
import { useSession } from '../stores/session';
import { monthNow, today, money, parseMoney, groupLedger } from '../domain';
import type { LedgerRecord } from '../types';
import LedgerCharts from '../components/LedgerCharts.vue';
const session = useSession();
const { items, loading, error, saving, load, save, remove } = useResource<LedgerRecord>('/ledger');
const month = ref(monthNow()),
  type = ref('all'),
  query = ref(''),
  dialog = ref(false),
  editing = ref<LedgerRecord | null>(null);
const form = reactive({
  type: 'expense',
  amount: '',
  category: '餐饮',
  date: today(),
  note: '',
  payer: session.user?.nickname || '我',
});
const expenseCategories = ['餐饮', '购物', '居家', '出行', '娱乐', '健康', '宝宝', '礼物', '其他'];
const incomeCategories = ['工资', '奖金', '礼金', '其他'];
const categories = computed(() => (form.type === 'income' ? incomeCategories : expenseCategories));
const stats = computed(() => groupLedger(items.value, month.value || monthNow()));
const monthLabel = computed(() => {
  const [year, value] = (month.value || monthNow()).split('-');
  return `${year} 年 ${Number(value)} 月`;
});
const normalizedQuery = computed(() => query.value.trim().toLowerCase());
const hasFilter = computed(() => type.value !== 'all' || !!normalizedQuery.value);
const filtered = computed(() =>
  stats.value.rows
    .filter(
      (i) =>
        (type.value === 'all' || i.type === type.value) &&
        `${i.category} ${i.note} ${i.payer}`.toLowerCase().includes(normalizedQuery.value),
    )
    .sort((a, b) => b.date.localeCompare(a.date)),
);
const matchingStats = computed(() => groupLedger(filtered.value, month.value || monthNow()));
const topExpense = computed(() => {
  const category = [...stats.value.categories].sort(
    (a, b) => b.value - a.value || a.name.localeCompare(b.name, 'zh-CN'),
  )[0];
  return category
    ? { ...category, percent: Math.round((category.value / stats.value.expense) * 100) }
    : null;
});
const expenseHint = computed(() => {
  const top = topExpense.value;
  if (!top) return '所选月份还没有支出记录，记录后可查看支出分布。';
  const leaders = stats.value.categories
    .filter((item) => item.value === top.value)
    .map((item) => item.name)
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  return leaders.length > 1
    ? `支出并列最多：${leaders.join('、')}，各 ¥ ${money(top.value)}，各占整月支出 ${top.percent}%。`
    : `支出最多的是 ${top.name}，¥ ${money(top.value)}，占整月支出 ${top.percent}%。`;
});
function clearFilters() {
  type.value = 'all';
  query.value = '';
}
function returnToCurrentMonth() {
  month.value = monthNow();
}
const members = computed(() =>
  [session.user?.nickname, session.partner?.nickname, '共同账户'].filter(Boolean),
);
function edit(item: LedgerRecord | null = null) {
  if (saving.value) return;
  editing.value = item;
  Object.assign(
    form,
    item
      ? { ...item, amount: (item.amountCents / 100).toFixed(2) }
      : {
          type: 'expense',
          amount: '',
          category: '餐饮',
          date: today(),
          note: '',
          payer: session.user?.nickname || '我',
        },
  );
  dialog.value = true;
}
async function submit() {
  if (saving.value) return;
  let cents;
  try {
    cents = parseMoney(form.amount);
  } catch (e) {
    ElMessage.warning(e.message);
    return;
  }
  if (!form.date || !form.category.trim()) {
    ElMessage.warning('请填写日期和分类');
    return;
  }
  const isNew = !editing.value;
  const savedMonth = form.date.slice(0, 7);
  try {
    await save(
      {
        type: form.type,
        amountCents: cents,
        category: form.category,
        date: form.date,
        note: form.note,
        payer: form.payer,
      },
      editing.value?.id,
    );
    if (isNew) {
      month.value = savedMonth;
      clearFilters();
    }
    dialog.value = false;
  } catch {}
}
</script>
<template>
  <PageHeader title="共同账本" description="柴米油盐也可爱，一起把日子过得心中有数。"
    ><el-button type="primary" @click="edit()"
      ><AppIcon name="plus" :size="16" />记一笔</el-button
    ></PageHeader
  ><LoadState :loading="loading" :error="error" @retry="load"
    ><div class="ledger-month">
      <el-date-picker
        v-model="month"
        type="month"
        value-format="YYYY-MM"
        format="YYYY 年 MM 月"
        :clearable="false"
        aria-label="选择账本月份"
      /><el-button v-if="month !== monthNow()" text @click="returnToCurrentMonth"
        >回到本月</el-button
      >
      <span class="ledger-scope">{{ monthLabel }} · 整月概览，共 {{ stats.rows.length }} 笔</span>
    </div>
    <div class="ledger-stats">
      <article class="panel">
        <span class="shortcut-icon sage"><AppIcon name="wallet" :size="23" /></span>
        <div>
          <small>整月收入</small><strong>¥ {{ money(stats.income) }}</strong>
        </div>
      </article>
      <article class="panel">
        <span class="shortcut-icon rose"><AppIcon name="meal" :size="23" /></span>
        <div>
          <small>整月支出</small><strong>¥ {{ money(stats.expense) }}</strong>
        </div>
      </article>
      <article class="panel balance">
        <span class="shortcut-icon gold"><AppIcon name="wish" :size="23" /></span>
        <div>
          <small>整月结余</small><strong>¥ {{ money(stats.balance) }}</strong>
        </div>
      </article>
    </div>
    <div class="ledger-insight panel">
      <AppIcon name="wallet" :size="20" />
      <div>
        <p>{{ expenseHint }}</p>
        <small
          >概览与图表统计所选整月；下方筛选只改变明细与匹配小计。结余为已记录收入减支出。</small
        >
      </div>
    </div>
    <LedgerCharts v-if="stats.rows.length" :stats="stats" :month-label="monthLabel" />
    <section class="ledger-records">
      <div class="toolbar">
        <div class="filter-tabs" role="group" aria-label="账本类型筛选">
          <button
            v-for="[key, label] in [
              ['all', '全部记录'],
              ['expense', '支出'],
              ['income', '收入'],
            ]"
            :key="key"
            class="filter-tab"
            :class="{ active: type === key }"
            :aria-pressed="type === key"
            @click="type = key"
          >
            {{ label }}
          </button>
        </div>
        <el-input
          v-model="query"
          placeholder="搜索分类、备注、付款人"
          aria-label="搜索账本明细"
          clearable
          ><template #prefix><AppIcon name="search" :size="15" /></template
        ></el-input>
      </div>
      <div class="ledger-matches" role="status" aria-live="polite" aria-atomic="true">
        <span
          ><strong>{{ filtered.length }}</strong> 笔{{ hasFilter ? '匹配记录' : '记录' }} ·
          {{ monthLabel }}</span
        >
        <span
          >匹配收入 ¥ {{ money(matchingStats.income) }} · 支出 ¥
          {{ money(matchingStats.expense) }}</span
        >
        <el-button v-if="hasFilter" text @click="clearFilters">清除筛选</el-button>
      </div>
      <div v-if="filtered.length" class="panel ledger-list">
        <div v-for="item in filtered" :key="item.id" class="ledger-row">
          <span class="ledger-category-icon" :class="item.type"
            ><AppIcon
              :name="
                item.type === 'income' ? 'wallet' : item.category === '餐饮' ? 'meal' : 'heart'
              "
              :size="22"
          /></span>
          <div class="ledger-record-title">
            <h3>
              {{ item.category }}<span>{{ item.note }}</span>
            </h3>
            <p>{{ item.date }}<i />{{ item.payer }}</p>
          </div>
          <strong class="ledger-amount" :class="item.type"
            >{{ item.type === 'income' ? '+' : '−' }} {{ money(item.amountCents) }}</strong
          >
          <div class="flex gap-0.5">
            <button class="icon-button" title="编辑账目" @click="edit(item)">
              <AppIcon name="edit" :size="16" /></button
            ><button class="icon-button" title="删除账目" @click="remove(item, '这笔账目')">
              <AppIcon name="trash" :size="16" />
            </button>
          </div>
        </div>
      </div>
      <div v-else class="panel">
        <EmptyState
          :title="hasFilter ? '没有匹配的账本记录' : '这个月的小账本，还是空白的'"
          :description="
            hasFilter
              ? '试试其他收支类型或关键词；清除筛选会保留所选月份。'
              : '从今天的一顿午饭开始，给共同生活记上第一笔。'
          "
          icon="wallet"
          :action="hasFilter ? '清除筛选' : '记下第一笔'"
          :action-icon="hasFilter ? 'close' : 'plus'"
          @action="hasFilter ? clearFilters() : edit()"
        />
      </div></section></LoadState
  ><el-dialog
    v-model="dialog"
    :title="editing ? '修改这笔账' : '记一笔小账'"
    width="min(520px,94vw)"
    :close-on-click-modal="!saving"
    :close-on-press-escape="!saving"
    :show-close="!saving"
    ><el-form label-position="top" :model="form" :disabled="saving" @submit.prevent="submit"
      ><el-form-item label="收支类型"
        ><el-radio-group
          v-model="form.type"
          @change="form.category = form.type === 'income' ? '工资' : '餐饮'"
          ><el-radio-button value="expense">支出</el-radio-button
          ><el-radio-button value="income">收入</el-radio-button></el-radio-group
        ></el-form-item
      ><el-form-item label="金额（元）" required
        ><el-input v-model="form.amount" inputmode="decimal" placeholder="0.00" size="large"
          ><template #prefix>¥</template></el-input
        ></el-form-item
      >
      <div class="form-grid">
        <el-form-item label="分类" required
          ><el-select v-model="form.category" allow-create filterable
            ><el-option
              v-for="c in categories"
              :key="c"
              :value="c"
              :label="c" /></el-select></el-form-item
        ><el-form-item label="日期" required
          ><el-date-picker v-model="form.date" value-format="YYYY-MM-DD" type="date" /><span
            v-if="!editing"
            class="form-hint"
            >新记录默认今天，请按实际发生日期修改。</span
          ></el-form-item
        >
      </div>
      <el-form-item :label="form.type === 'income' ? '收款人' : '付款人'"
        ><el-select v-model="form.payer" allow-create filterable
          ><el-option
            v-for="p in members"
            :key="p"
            :value="p"
            :label="p" /></el-select></el-form-item
      ><el-form-item label="备注"
        ><el-input
          v-model="form.note"
          type="textarea"
          :rows="3"
          maxlength="500"
          placeholder="给这笔账留一句话"
      /></el-form-item>
      <div class="flex justify-end gap-2.5 pt-4">
        <el-button :disabled="saving" @click="dialog = false">取消</el-button
        ><el-button type="primary" native-type="submit" :loading="saving">记进账本</el-button>
      </div></el-form
    ></el-dialog
  >
</template>
<style scoped>
.ledger-month {
  flex-wrap: wrap;
  gap: 12px;
}
.ledger-scope {
  color: var(--el-text-color-regular);
  font-size: 13px;
}
.ledger-insight {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 18px 22px;
  margin-bottom: 22px;
  line-height: 1.8;
}
.ledger-insight svg {
  margin-top: 3px;
  color: var(--accent-dark);
}
.ledger-insight small {
  display: block;
  color: var(--el-text-color-regular);
  margin-top: 4px;
}
.ledger-matches {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 20px;
  padding-bottom: 16px;
  color: var(--el-text-color-regular);
  font-size: 13px;
}
.ledger-stats small,
.ledger-record-title p,
.ledger-record-title h3 > span {
  color: var(--el-text-color-regular);
}
.ledger-stats strong {
  color: var(--ink);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.ledger-stats .balance strong {
  color: var(--accent-dark);
}
@media (max-width: 620px) {
  .ledger-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .ledger-stats .balance {
    grid-column: 1 / -1;
  }
  .ledger-stats strong {
    font-size: clamp(16px, 4.8vw, 22px);
  }
  .ledger-stats small {
    font-size: 12px;
  }
  .ledger-matches {
    gap: 6px;
    flex-direction: column;
    align-items: flex-start;
  }
  .ledger-row .icon-button {
    width: 44px;
    height: 44px;
  }
  .ledger-row {
    display: grid;
    grid-template-columns: 37px minmax(0, 1fr) auto;
  }
  .ledger-row > .flex {
    grid-column: 2 / -1;
    justify-self: end;
  }
  .ledger-record-title p {
    flex-wrap: wrap;
  }
  .ledger-insight {
    padding: 16px;
  }
}
</style>
