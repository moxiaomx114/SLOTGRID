const paths = {
  logo: '<path d="M4 4h12l4 4v12H8l-4-4V4Z"/><path d="M7 7v7l3 3h7v-7l-3-3H7Z"/><path d="m12 9 3 3-3 3-3-3 3-3Z"/>',
  agent: '<path d="M4 5h6l2 2 2-2h6v5l-2 2 2 2v5h-6l-2-2-2 2H4v-5l2-2-2-2V5Z"/><path d="M9 9h6m-6 6h6m-3-6v6"/>',
  horizon: '<path d="M3 5h18M3 12h18M3 19h18"/><path d="m7 3-2 2 2 2m10 3-2 2 2 2M8 17l-2 2 2 2"/><path d="M12 3v4m-3 3v4m6 3v4"/>',
  campus: '<path d="m3 9 9-5 9 5-9 5-9-5Z"/><path d="M5 11v5l7 4 7-4v-5m-7 3v6"/><path d="M12 8v.01"/>',
  blackbox: '<path d="M4 4h16v16H4z"/><path d="M8 8h8v8H8zM8 12h8M12 8v8"/><path d="M2 8h2m16 0h2M2 16h2m16 0h2"/>',
  sync: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.7 9A7 7 0 0 1 18 6l2 1m-16 10 2-1a7 7 0 0 0 12.3-3"/>',
  collapse: '<path d="M14 4h6v16h-6M10 8l-4 4 4 4m-4-4h11"/>',
  expand: '<path d="M10 4H4v16h6M14 8l4 4-4 4m4-4H7"/>',
  "theme-day": '<circle cx="12" cy="12" r="3.5"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3M4.9 4.9 7 7m10 10 2.1 2.1m0-14.2L17 7M7 17l-2.1 2.1"/>',
  "theme-night": '<path d="M19.5 15.2A8 8 0 0 1 8.8 4.5 8.5 8.5 0 1 0 19.5 15.2Z"/><path d="M16 3v3m-1.5-1.5h3"/>',
  motion: '<path d="M3 12h4l2-6 4 12 2-6h6"/><path d="M3 5h3m12 14h3"/>',
  "campus-pin": '<path d="M12 21s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12Z"/><path d="M12 12a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"/>',
  session: '<path d="M4 4h16v12H4zM8 20h8m-4-4v4"/><path d="M7 8h5m-5 3h8"/>',
  mobile: '<rect x="6" y="2.5" width="12" height="19" rx="0.5"/><path d="M10 5h4m-3 13h2"/>',
  usb: '<path d="M12 21V5m0 0L9 8m3-3 3 3m-3 4H7l-2 2v3m7-5h5l2 2v3"/><circle cx="5" cy="19" r="1.5"/><path d="M18.5 18h.01"/><path d="M12 3V2"/>',
  wifi: '<path d="M3 9a14 14 0 0 1 18 0M6 12a9.5 9.5 0 0 1 12 0m-9 3a5 5 0 0 1 6 0"/><path d="M12 19h.01"/>',
  ledger: '<path d="M5 3h14v18H5zM8 7h8m-8 4h8m-8 4h5"/><path d="m14 17 2 2 4-5"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.7 9A7 7 0 0 1 18 6l2 1m-16 10 2-1a7 7 0 0 0 12.3-3"/>',
  save: '<path d="M4 3h13l4 4v14H4z"/><path d="M8 3v6h8V3m-8 18v-8h8v8"/>',
  plus: '<path d="M12 4v16M4 12h16"/>',
  trash: '<path d="M4 7h16m-14 0 1 14h10l1-14M9 7V4h6v3m-5 4v6m4-6v6"/>',
  check: '<path d="m4 12 5 5L20 6"/>',
  warn: '<path d="m12 3 10 18H2L12 3Z"/><path d="M12 9v5m0 3h.01"/>',
  close: '<path d="m5 5 14 14M19 5 5 19"/>',
};

export const SLOTGRID_ICONS = Object.freeze({ ...paths });

export function icon(name, options = {}) {
  const { size = 18, className = "", label = "" } = options;
  const glyph = SLOTGRID_ICONS[name];
  if (!glyph) return "";
  const cleanLabel = String(label).replace(/[&<>"]/g, "");
  const accessibility = cleanLabel ? 'role="img" aria-label="' + cleanLabel + '"' : 'aria-hidden="true"';
  const dimensions = Number(size) || 18;
  return '<svg class="icon' + (className ? " " + className : "") + '" width="' + dimensions
    + '" height="' + dimensions + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
    + 'stroke-width="1.7" stroke-linecap="square" stroke-linejoin="miter" ' + accessibility
    + ' xmlns="http://www.w3.org/2000/svg">' + glyph + "</svg>";
}
