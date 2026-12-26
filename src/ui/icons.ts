/**
 * Minimal geometric inline SVG icon helpers (zero external dependencies, CSP-safe).
 */
function svg(viewBox: string, body: string, size = 16, className = 'icon'): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const el = document.createElementNS(ns, 'svg');
  el.setAttribute('viewBox', viewBox);
  el.setAttribute('width', String(size));
  el.setAttribute('height', String(size));
  el.setAttribute('fill', 'none');
  el.setAttribute('stroke', 'currentColor');
  el.setAttribute('stroke-width', '1.75');
  el.setAttribute('stroke-linecap', 'round');
  el.setAttribute('stroke-linejoin', 'round');
  el.setAttribute('aria-hidden', 'true');
  el.setAttribute('class', className);
  el.innerHTML = body;
  return el;
}

export const icons = {
  logo: () =>
    svg(
      '0 0 24 24',
      '<rect x="3" y="5" width="7" height="14" rx="2"/><rect x="14" y="5" width="7" height="14" rx="2"/><path d="M10 12h4"/><circle cx="6.5" cy="9.5" r="1" fill="currentColor" stroke="none"/><circle cx="17.5" cy="14.5" r="1" fill="currentColor" stroke="none"/>',
      20,
      'brand-icon'
    ),
  upload: () =>
    svg('0 0 24 24', '<path d="M12 16V4m0 0-4 4m4-4 4 4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>'),
  links: () =>
    svg('0 0 24 24', '<circle cx="6" cy="12" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="m8.7 10.7 6.6-3.4m-6.6 6 6.6 3.4"/>'),
  shield: () =>
    svg('0 0 24 24', '<path d="M12 3 5 6v6c0 4.6 3 8.1 7 9 4-.9 7-4.4 7-9V6l-7-3z"/><path d="m9.5 12 1.8 1.8 3.4-3.6"/>'),
  sliders: () =>
    svg('0 0 24 24', '<path d="M4 6h10m4 0h2M4 12h4m4 0h8M4 18h12m4 0h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>'),
  download: () =>
    svg('0 0 24 24', '<path d="M12 4v12m0 0-4-4m4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>'),
  sun: () =>
    svg('0 0 24 24', '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4"/>'),
  moon: () =>
    svg('0 0 24 24', '<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/>'),
  trash: () =>
    svg('0 0 24 24', '<path d="M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13"/>'),
  check: () => svg('0 0 24 24', '<path d="m5 12 4.5 4.5L19 7"/>', 14),
  alert: () =>
    svg('0 0 24 24', '<path d="M12 4 3 20h18L12 4z"/><path d="M12 10v4m0 3h.01"/>', 15),
  plus: () => svg('0 0 24 24', '<path d="M12 5v14M5 12h14"/>', 14),
  x: () => svg('0 0 24 24', '<path d="M6 6l12 12M18 6 6 18"/>', 14),
  lock: () =>
    svg('0 0 24 24', '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>', 13),
};
