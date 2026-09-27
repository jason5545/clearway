// Verdict → tone → glyph. One scale for route and elevator verdicts, so the page, the ribbon and the
// drawings share colours (CSS classes t-<tone>) and every state also differs by SHAPE, not colour alone.

export const TONE = {
  OK: 'ok', FITS: 'ok',
  CAUTION: 'caution', STRAIGHT_IN: 'caution',
  ROAD_CAUTION: 'road', SQUEEZE: 'road',
  NG: 'ng', CANT_ENTER: 'ng', NO_ELEVATOR: 'ng', NO_ROUTE: 'ng',
  LAST_RESORT: 'last',
  NO_DATA: 'nodata',
};
export const tone = (key) => TONE[key] ?? 'nodata';

// 24×24 stroke icons: circle-check / triangle / diamond (road sign) / no-entry / octagon / dashed circle.
const SHAPES = {
  ok: '<circle cx="12" cy="12" r="9"/><path d="M8 12.4l2.7 2.7L16.2 9.6"/>',
  caution: '<path d="M12 3.6L21.2 19.6H2.8Z"/><path d="M12 10v4"/><path d="M12 17h.01"/>',
  road: '<path d="M12 2.8L21.2 12 12 21.2 2.8 12Z"/><path d="M12 8.4v4.4"/><path d="M12 15.8h.01"/>',
  ng: '<circle cx="12" cy="12" r="9"/><path d="M5.8 18.2L18.2 5.8"/>',
  last: '<path d="M8.3 3h7.4L21 8.3v7.4L15.7 21H8.3L3 15.7V8.3Z"/><path d="M12 7.6v5.2"/><path d="M12 16.4h.01"/>',
  nodata: '<circle cx="12" cy="12" r="9" stroke-dasharray="2.6 2.6"/><path d="M9.7 9.6a2.4 2.4 0 1 1 3.3 2.2c-.6.3-1 .8-1 1.4v.4"/><path d="M12 16.6h.01"/>',
};
const ICONS = {
  ...SHAPES,
  train: '<rect x="6" y="3" width="12" height="14" rx="3"/><path d="M6 10.5h12"/><path d="M9 20.5l-1.5 1.5"/><path d="M15 20.5l1.5 1.5"/><path d="M9.5 14h.01"/><path d="M14.5 14h.01"/>',
  walk: '<circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="6" r="2.2"/><path d="M8.2 18H15a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h6.8"/>',
  elevator: '<rect x="4" y="3" width="16" height="18" rx="1.5"/><path d="M12 3v18"/><path d="M6.5 10l1.5-1.5L9.5 10"/><path d="M14.5 14l1.5 1.5 1.5-1.5"/>',
  swap: '<path d="M7 4v16"/><path d="M4 7l3-3 3 3"/><path d="M17 20V4"/><path d="M14 17l3 3 3-3"/>',
  minus: '<path d="M6 12h12"/>',
  plus: '<path d="M12 6v12"/><path d="M6 12h12"/>',
  ext: '<path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
};

/** Inline SVG icon drawn in currentColor. */
export function icon(name, size = 20) {
  return `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ICONS.nodata}</svg>`;
}

/** Verdict glyph: the tone's shape, coloured by the t-<tone> class. */
export function glyph(key, size = 20) {
  const t = tone(key);
  return `<span class="glyph t-${t}">${icon(t, size)}</span>`;
}
