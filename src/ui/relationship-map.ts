import type { ManagedRelationship, RelationshipSuggestion } from '../engine/relationships';
import type { LoadedTableEntry } from './state';

/**
 * Renders an interactive, responsive inline-SVG entity relationship diagram
 * showing imported tables, PK/FK ports, confirmed edges (solid accent),
 * unconfirmed edges (dashed neutral), and candidate suggestions (dashed amber).
 */
export function renderRelationshipMap(
  tables: LoadedTableEntry[],
  primaryKeys: Record<string, string>,
  relationships: ManagedRelationship[],
  suggestions: RelationshipSuggestion[],
  selectedEdgeId: string | null,
  onSelectEdge: (edgeId: string) => void
): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'er-map-wrap';

  if (tables.length === 0) {
    wrap.innerHTML = '<div class="empty-state">Import tables to view the relationship map.</div>';
    return wrap;
  }

  const NODE_W = 210;
  const HEADER_H = 34;
  const ROW_H = 22;
  const GAP_X = 96;
  const GAP_Y = 38;
  const PAD = 26;

  // Layout tables cleanly in 2–3 columns
  const cols = tables.length <= 3 ? tables.length : Math.min(3, Math.ceil(Math.sqrt(tables.length)));
  const positions = new Map<string, { x: number; y: number; h: number; shownCols: string[] }>();

  let curY = PAD;
  for (let rowStart = 0; rowStart < tables.length; rowStart += cols) {
    const slice = tables.slice(rowStart, rowStart + cols);
    let maxRowH = 0;
    slice.forEach((t, idx) => {
      // Keep node compact: show PK, FK columns, plus first few columns up to 7
      const pk = primaryKeys[t.tableName] ?? '';
      const fkCols = new Set<string>();
      for (const r of relationships) {
        if (r.fromTable === t.tableName) fkCols.add(r.fromColumn);
        if (r.toTable === t.tableName) fkCols.add(r.toColumn);
      }
      for (const s of suggestions) {
        if (s.fromTable === t.tableName) fkCols.add(s.fromColumn);
      }
      const ordered = [...new Set([pk, ...fkCols, ...t.parsed.headers])].filter(Boolean).slice(0, 7);
      const h = HEADER_H + ordered.length * ROW_H + 10;
      const x = PAD + idx * (NODE_W + GAP_X);
      positions.set(t.tableName, { x, y: curY, h, shownCols: ordered });
      if (h > maxRowH) maxRowH = h;
    });
    curY += maxRowH + GAP_Y;
  }

  const svgW = Math.max(680, PAD * 2 + cols * NODE_W + (cols - 1) * GAP_X);
  const svgH = Math.max(220, curY);

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${svgW} ${svgH}`);
  svg.setAttribute('class', 'er-svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Visual table relationship map showing primary keys, foreign keys, and suggested links');

  // Arrow markers
  const defs = document.createElementNS(ns, 'defs');
  for (const [id, colorVar] of [
    ['arrow-confirmed', 'var(--accent)'],
    ['arrow-suggested', 'var(--warn)'],
    ['arrow-unconfirmed', 'var(--text-dim)'],
  ]) {
    const marker = document.createElementNS(ns, 'marker');
    marker.setAttribute('id', id!);
    marker.setAttribute('viewBox', '0 0 10 10');
    marker.setAttribute('refX', '9');
    marker.setAttribute('refY', '5');
    marker.setAttribute('markerWidth', '6');
    marker.setAttribute('markerHeight', '6');
    marker.setAttribute('orient', 'auto-start-reverse');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M 0 1 L 10 5 L 0 9 z');
    path.setAttribute('fill', colorVar!);
    marker.append(path);
    defs.append(marker);
  }
  svg.append(defs);

  const portCoord = (table: string, col: string, side: 'left' | 'right'): { x: number; y: number } | null => {
    const pos = positions.get(table);
    if (!pos) return null;
    const idx = Math.max(0, pos.shownCols.indexOf(col));
    return {
      x: side === 'left' ? pos.x : pos.x + NODE_W,
      y: pos.y + HEADER_H + idx * ROW_H + ROW_H / 2 + 2,
    };
  };

  // Draw edges first (behind nodes)
  const allEdges: Array<{
    id: string;
    fromTable: string;
    fromColumn: string;
    toTable: string;
    toColumn: string;
    kind: 'confirmed' | 'unconfirmed' | 'suggested';
    label: string;
  }> = [
    ...relationships.map((r) => ({
      id: r.id,
      fromTable: r.fromTable,
      fromColumn: r.fromColumn,
      toTable: r.toTable,
      toColumn: r.toColumn,
      kind: (r.confirmed ? 'confirmed' : 'unconfirmed') as 'confirmed' | 'unconfirmed',
      label: r.domain,
    })),
    ...suggestions.map((s) => ({
      id: s.id,
      fromTable: s.fromTable,
      fromColumn: s.fromColumn,
      toTable: s.toTable,
      toColumn: s.toColumn,
      kind: 'suggested' as const,
      label: `${(s.overlapRatio * 100).toFixed(0)}%`,
    })),
  ];

  allEdges.forEach((edge, i) => {
    const fromPos = positions.get(edge.fromTable);
    const toPos = positions.get(edge.toTable);
    if (!fromPos || !toPos) return;

    const fromIsLeft = fromPos.x <= toPos.x;
    const p1 = portCoord(edge.fromTable, edge.fromColumn, fromIsLeft ? 'right' : 'left');
    const p2 = portCoord(edge.toTable, edge.toColumn, fromIsLeft ? 'left' : 'right');
    if (!p1 || !p2) return;

    const span = Math.abs(p2.x - p1.x);
    const bend = Math.max(40, span * 0.42) + (i % 3) * 8;
    const c1x = fromIsLeft ? p1.x + bend : p1.x - bend;
    const c2x = fromIsLeft ? p2.x - bend : p2.x + bend;

    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', `M ${p1.x} ${p1.y} C ${c1x} ${p1.y}, ${c2x} ${p2.y}, ${p2.x} ${p2.y}`);
    path.setAttribute('class', `er-edge ${edge.kind}${selectedEdgeId === edge.id ? ' selected' : ''}`);
    path.setAttribute('marker-end', `url(#arrow-${edge.kind})`);
    path.style.cursor = 'pointer';
    const title = document.createElementNS(ns, 'title');
    title.textContent = `${edge.fromTable}.${edge.fromColumn} → ${edge.toTable}.${edge.toColumn} (${edge.kind}: ${edge.label})`;
    path.append(title);
    path.addEventListener('click', () => onSelectEdge(edge.id));
    svg.append(path);
  });

  // Draw table nodes
  for (const t of tables) {
    const pos = positions.get(t.tableName);
    if (!pos) continue;
    const g = document.createElementNS(ns, 'g');

    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', String(pos.x));
    rect.setAttribute('y', String(pos.y));
    rect.setAttribute('width', String(NODE_W));
    rect.setAttribute('height', String(pos.h));
    rect.setAttribute('rx', '8');
    rect.setAttribute('class', 'er-node-rect');
    g.append(rect);

    const hdr = document.createElementNS(ns, 'rect');
    hdr.setAttribute('x', String(pos.x + 1));
    hdr.setAttribute('y', String(pos.y + 1));
    hdr.setAttribute('width', String(NODE_W - 2));
    hdr.setAttribute('height', String(HEADER_H - 1));
    hdr.setAttribute('rx', '7');
    hdr.setAttribute('class', 'er-node-header');
    g.append(hdr);

    const title = document.createElementNS(ns, 'text');
    title.setAttribute('x', String(pos.x + 12));
    title.setAttribute('y', String(pos.y + 21));
    title.setAttribute('fill', 'var(--text)');
    title.setAttribute('font-size', '12.5');
    title.setAttribute('font-weight', '650');
    title.textContent = t.tableName;
    g.append(title);

    const count = document.createElementNS(ns, 'text');
    count.setAttribute('x', String(pos.x + NODE_W - 10));
    count.setAttribute('y', String(pos.y + 21));
    count.setAttribute('text-anchor', 'end');
    count.setAttribute('fill', 'var(--text-dim)');
    count.setAttribute('font-size', '11');
    count.textContent = `${t.parsed.rows.length.toLocaleString()}r`;
    g.append(count);

    const pk = primaryKeys[t.tableName] ?? '';
    pos.shownCols.forEach((col, idx) => {
      const y = pos.y + HEADER_H + idx * ROW_H + 15;
      const isPk = col === pk;
      const colText = document.createElementNS(ns, 'text');
      colText.setAttribute('x', String(pos.x + 12));
      colText.setAttribute('y', String(y));
      colText.setAttribute('fill', isPk ? 'var(--accent)' : 'var(--text-muted)');
      colText.setAttribute('font-size', '11.5');
      colText.setAttribute('font-family', 'ui-monospace, SFMono-Regular, Menlo, monospace');
      colText.textContent = col.length > 20 ? `${col.slice(0, 19)}…` : col;
      g.append(colText);

      if (isPk) {
        const tag = document.createElementNS(ns, 'text');
        tag.setAttribute('x', String(pos.x + NODE_W - 10));
        tag.setAttribute('y', String(y));
        tag.setAttribute('text-anchor', 'end');
        tag.setAttribute('fill', 'var(--accent)');
        tag.setAttribute('font-size', '10');
        tag.setAttribute('font-weight', '700');
        tag.textContent = 'PK';
        g.append(tag);
      }
    });

    svg.append(g);
  }

  wrap.append(svg);
  return wrap;
}
