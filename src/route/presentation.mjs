/** 將下車道 run 寫成卡片的一句說明。 */
export function roadRunSentence(run) {
  const down = run.rampDown
    ? `前方 ${run.rampDown.metersBefore.toFixed(1)} m 的${run.rampDown.hand === 'left' ? '左' : '右'}手邊斜坡道可下到車道。`
    : '前 100 m 內沒有登錄的斜坡道可以下車道。';
  const along = `沿車道 ${run.meters.toFixed(1)} m。`;
  const up = run.rampUp
    ? `後方 ${run.rampUp.metersAfter.toFixed(1)} m 的${run.rampUp.hand === 'left' ? '左' : '右'}手邊斜坡道可回人行道。`
    : '後 100 m 內沒有登錄的斜坡道可以回人行道。';
  return `${down}${along}${up}`;
}
