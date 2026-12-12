<script setup lang="ts">
import { ref, onMounted, onUnmounted, watch, nextTick } from 'vue';
import * as echarts from 'echarts/core';
import { PieChart, BarChart } from 'echarts/charts';
import { TooltipComponent, LegendComponent, GridComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { money } from '../domain';
echarts.use([PieChart, BarChart, TooltipComponent, LegendComponent, GridComponent, CanvasRenderer]);
const props = defineProps<{ stats: any; monthLabel?: string }>();
const categoryEl = ref<HTMLElement>(),
  trendEl = ref<HTMLElement>();
let categoryChart: echarts.ECharts, trendChart: echarts.ECharts, observer: ResizeObserver;
const colors = [
  '#9ead86',
  '#d7b197',
  '#d7c58d',
  '#a4bdb6',
  '#c5bdca',
  '#c3c69e',
  '#d1b1ac',
  '#b0bccb',
];
function draw() {
  if (!categoryChart || !trendChart) return;
  categoryChart.setOption({
    color: colors,
    tooltip: { trigger: 'item', formatter: (p: any) => `${p.name}<br/>¥ ${money(p.value)}` },
    legend: {
      bottom: 0,
      icon: 'circle',
      itemWidth: 7,
      textStyle: { fontSize: 10, color: '#a39a84' },
    },
    series: [
      {
        type: 'pie',
        radius: ['45%', '70%'],
        center: ['50%', '42%'],
        avoidLabelOverlap: true,
        label: { show: false },
        data: props.stats.categories,
      },
    ],
  });
  const days = Object.keys(props.stats.days).sort();
  trendChart.setOption({
    color: ['#9ead86', '#d5b29c'],
    tooltip: { trigger: 'axis', valueFormatter: (v: any) => `¥ ${money(v)}` },
    grid: { top: 23, left: 45, bottom: 33, right: 15 },
    legend: { top: 0, icon: 'circle', itemWidth: 7, textStyle: { fontSize: 10, color: '#a39a84' } },
    xAxis: {
      type: 'category',
      data: days.map((d) => d.slice(5)),
      axisLabel: { color: '#ada48f', fontSize: 9 },
      axisTick: { show: false },
      axisLine: { lineStyle: { color: '#e9e5d9' } },
    },
    yAxis: {
      type: 'value',
      axisLabel: { color: '#ada48f', fontSize: 9, formatter: (v: number) => v / 100 },
      splitLine: { lineStyle: { color: '#f0ede4', type: 'dashed' } },
    },
    series: [
      {
        name: '收入',
        type: 'bar',
        barMaxWidth: 15,
        itemStyle: { borderRadius: [3, 3, 0, 0] },
        data: days.map((d) => props.stats.days[d].income),
      },
      {
        name: '支出',
        type: 'bar',
        barMaxWidth: 15,
        itemStyle: { borderRadius: [3, 3, 0, 0] },
        data: days.map((d) => props.stats.days[d].expense),
      },
    ],
  });
}
onMounted(async () => {
  await nextTick();
  categoryChart = echarts.init(categoryEl.value);
  trendChart = echarts.init(trendEl.value);
  draw();
  observer = new ResizeObserver(() => {
    categoryChart.resize();
    trendChart.resize();
  });
  observer.observe(categoryEl.value);
  observer.observe(trendEl.value);
});
watch(
  () => props.stats,
  () => nextTick(draw),
  { deep: true },
);
onUnmounted(() => {
  observer?.disconnect();
  categoryChart?.dispose();
  trendChart?.dispose();
});
</script>
<template>
  <div class="ledger-charts">
    <section class="panel min-w-0">
      <div class="section-head">
        <h3>支出都花在哪里</h3>
        <span class="muted">分类统计</span>
      </div>
      <div v-if="!stats.expense" class="chart-empty">所选月份暂无支出，分类图暂无数据。</div>
      <div
        ref="categoryEl"
        class="chart-canvas"
        role="img"
        :aria-label="`${monthLabel || '所选月份'}支出分类饼图`"
      />
      <details v-if="stats.categories.length" class="chart-data">
        <summary>查看分类金额</summary>
        <ul>
          <li v-for="item in stats.categories" :key="item.name">
            {{ item.name }}：¥ {{ money(item.value) }}
          </li>
        </ul>
      </details>
    </section>
    <section class="panel min-w-0">
      <div class="section-head">
        <h3>所选月份的生活曲线</h3>
        <span class="muted">每日收支 · 元</span>
      </div>
      <div
        ref="trendEl"
        class="chart-canvas"
        role="img"
        :aria-label="`${monthLabel || '所选月份'}每日收支柱状图`"
      />
      <details class="chart-data">
        <summary>查看每日收支金额</summary>
        <ul>
          <li v-for="date in Object.keys(stats.days).sort()" :key="date">
            {{ date }}：收入 ¥ {{ money(stats.days[date].income) }}，支出 ¥
            {{ money(stats.days[date].expense) }}
          </li>
        </ul>
      </details>
    </section>
  </div>
</template>
<style scoped>
.chart-empty {
  color: var(--el-text-color-regular);
  font-size: 13px;
  padding-top: 8px;
}
.chart-data {
  color: var(--el-text-color-regular);
  font-size: 13px;
  line-height: 1.9;
}
.chart-data summary {
  cursor: pointer;
  min-height: 44px;
  padding: 12px 0;
}
.chart-data summary:focus-visible {
  outline: 2px solid var(--accent-dark);
  outline-offset: 2px;
}
.chart-data ul {
  padding-left: 18px;
  margin: 4px 0;
}
</style>
