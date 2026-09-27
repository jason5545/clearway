const HAND = { left: '左', right: '右' };
// 斜坡道距車道段端點不到 0.5 m 時，寫「就在那裡」，不寫「0.0 m」。
const AT_EDGE_M = 0.5;

/** 下車道 run 的標題：第幾段、哪條路、車道風險等級。「（無名路徑）」只在整段都沒有路名時才寫。 */
export function roadRunTitle(run, index, verdictLabel) {
  const named = (run.roads ?? []).filter((name) => name !== '（無名路徑）');
  const roads = named.length ? named.join('、') : '無名路徑';
  return `下車道 ${index + 1}：${roads}（${verdictLabel}）`;
}

/**
 * 將下車道 run 寫成卡片的一句說明。距離都照行進方向算：
 * 下去的斜坡道在進車道之前，回人行道的斜坡道在出車道之後，所以不用「前方／後方」。
 */
export function roadRunSentence(run) {
  const down = !run.rampDown
    ? '進車道前 100 m 內沒有登錄的斜坡道可以下去。'
    : run.rampDown.metersBefore < AT_EDGE_M
      ? `進車道的地方，${HAND[run.rampDown.hand]}手邊就有斜坡道可以下去。`
      : `進車道前 ${run.rampDown.metersBefore.toFixed(1)} m，${HAND[run.rampDown.hand]}手邊有斜坡道可以下去。`;
  const along = `沿車道走 ${run.meters.toFixed(1)} m。`;
  const up = !run.rampUp
    ? '出車道後 100 m 內沒有登錄的斜坡道可以回人行道。'
    : run.rampUp.metersAfter < AT_EDGE_M
      ? `出車道的地方，${HAND[run.rampUp.hand]}手邊就有斜坡道可以回人行道。`
      : `出車道後再走 ${run.rampUp.metersAfter.toFixed(1)} m，${HAND[run.rampUp.hand]}手邊有斜坡道可以回人行道。`;
  return `${down}${along}${up}`;
}
