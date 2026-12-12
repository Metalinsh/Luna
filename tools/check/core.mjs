/**
 * 核心功能的轻量冒烟（原先完全没有覆盖的三块）：
 *   1) 音乐库显示名可改、可还原（只改库内显示名，不动目录）
 *   2) 统计页：/api/stats 契约 + 界面真的渲染出统计卡片
 *   3) 扫描报告：/api/scan/status 的结构（未扫描时 lastReport 为 null 也算正常）
 *
 * 只做「功能还在、契约没断」的冒烟，不在这里展开细节。
 */
import { failCheck, ok, j, ev, openApp, finish } from './harness.mjs';

await openApp();

try {
  console.log('\n— 音乐库显示名 —');
  const before = (await j('/api/libraries')).libraries[0];
  ok('至少有一个音乐库可供改名', Boolean(before), before?.path);
  const tempName = `自检库名-${Date.now() % 10000}`;
  const renamed = (await j(`/api/libraries/${before.id}`, {
    method: 'PATCH', body: { displayName: tempName },
  })).library;
  ok('PATCH 改名返回新显示名', renamed?.display_name === tempName, renamed?.display_name);
  const listed = (await j('/api/libraries')).libraries.find((l) => l.id === before.id);
  ok('列表里读到新显示名（已落库）', listed?.display_name === tempName, listed?.display_name);
  const restored = (await j(`/api/libraries/${before.id}`, {
    method: 'PATCH', body: { displayName: before.display_name ?? '' },
  })).library;
  ok('显示名可还原（不动物理目录）', (restored?.display_name ?? '') === (before.display_name ?? ''),
    `${JSON.stringify(before.display_name)} → ${JSON.stringify(restored?.display_name)}`);

  console.log('\n— 统计页 —');
  const stats = (await j('/api/stats')).stats;
  ok('/api/stats 返回核心计数',
    Number.isFinite(stats?.albums) && Number.isFinite(stats?.tracks) && Number.isFinite(stats?.tags),
    `albums=${stats?.albums} tracks=${stats?.tracks} tags=${stats?.tags}`);
  const cards = await ev(`(async () => {
    // 先回专辑墙再进统计：直接设同一个 hash 不会触发 hashchange（上一次检查可能就停在统计页）
    location.hash = '#/';
    await new Promise(z => setTimeout(z, 600));
    location.hash = '#/stats';
    // loadStats 会并发拉多个接口；固定等待在机器忙时会不够，改为轮询到卡片出现
    for (let i = 0; i < 40; i += 1) {
      if (document.querySelectorAll('#statsPanel .stat-card').length >= 6) break;
      await new Promise(z => setTimeout(z, 250));
    }
    return {
      view: document.querySelector('#viewStats')?.hidden === false,
      cards: document.querySelectorAll('#statsPanel .stat-card').length,
    };
  })()`);
  ok('统计视图渲染出统计卡片', cards.view === true && cards.cards >= 6, `${cards.cards} 张卡片`);

  console.log('\n— 扫描报告 —');
  const scan = await j('/api/scan/status');
  const report = scan.lastReport;
  ok('扫描状态接口给出 state 与 lastReport 字段',
    Boolean(scan.state) && 'lastReport' in scan && scan.running === false,
    `running=${scan.running} lastReport=${report ? '有' : 'null'}`);
} catch (err) {
  console.error('验证异常：', err.message);
  failCheck('验证脚本异常', err.message);
}

await finish();
