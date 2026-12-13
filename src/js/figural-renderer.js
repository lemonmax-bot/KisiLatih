/**
 * Programmatic Figural SVG Renderer & Whitelist Sanitizer — KisiLatih (M2)
 *
 * Implements GATE3_TECH_SPEC.md §9 and GATE3_ADDENDUM.md §E:
 * - Renders structured geometry data (`figure.spec` or option `figure_spec`) into deterministic,
 *   geometrically exact SVG strings (or DOM `<svg>` elements when `document` is provided).
 * - Supports single-frame shape lists (`Array<Shape>`) as well as multi-panel serial/analogy/matrix
 *   specifications (`{ panels: [{ label?: string, shapes: Array<Shape> }], layout?: 'row' | 'grid-2x2' | 'grid-3x3' }`).
 * - Supported shapes: `square`, `rect`, `circle`, `line`, `polygon`, `polyline`, `triangle`,
 *   `arrow`, `dot`, `arc`, `diamond`, `cross`, `pentagon`, `hexagon`, `star`.
 * - Supported transforms: `x`, `y`, `size`, `width`, `height`, `rotation_deg`, `reflection`
 *   (`none | horizontal | vertical`).
 * - Whitelist SVG Sanitizer (`sanitizeSvgString`): rejects any SVG containing `<script>`,
 *   `<foreignObject>`, inline `on*` event handlers, `javascript:` URIs, external `href`/`xlink:href`,
 *   or non-whitelisted tags. Unsafe inputs throw an Error so the question is routed to quarantine.
 */

import { inspectUnsafeSvgContent, validateGeometrySpec } from './question-validator.js';

export const SVG_ELEMENT_WHITELIST = new Set([
  'svg',
  'g',
  'path',
  'rect',
  'circle',
  'line',
  'polygon',
  'polyline',
  'text'
]);

const SAFE_COLOR_PATTERN = /^(?:none|#[0-9a-fA-F]{3,8}|rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\)|currentColor|black|white|gray|grey|stone|slate)$/i;

function sanitizeColor(colorValue, fallback = '#1c1917') {
  if (typeof colorValue !== 'string') return fallback;
  const trimmed = colorValue.trim();
  return SAFE_COLOR_PATTERN.test(trimmed) ? trimmed : fallback;
}

function escapeXmlAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Generates regular polygon points around center `(cx, cy)` with radius `r`.
 *
 * @param {number} cx
 * @param {number} cy
 * @param {number} r
 * @param {number} sides
 * @param {number} [startAngleDeg=-90]
 * @returns {string}
 */
function buildRegularPolygonPoints(cx, cy, r, sides, startAngleDeg = -90) {
  const pts = [];
  for (let i = 0; i < sides; i++) {
    const angleRad = ((startAngleDeg + (i * 360) / sides) * Math.PI) / 180;
    const px = Number((cx + r * Math.cos(angleRad)).toFixed(2));
    const py = Number((cy + r * Math.sin(angleRad)).toFixed(2));
    pts.push(`${px},${py}`);
  }
  return pts.join(' ');
}

/**
 * Renders a single structured geometry shape entry into an SVG element string.
 *
 * @param {object} item
 * @returns {string}
 */
export function renderShapeToSvgElement(item) {
  const x = typeof item.x === 'number' && Number.isFinite(item.x) ? item.x : 50;
  const y = typeof item.y === 'number' && Number.isFinite(item.y) ? item.y : 50;
  const size = typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 36;
  const stroke = sanitizeColor(item.stroke, '#1c1917');
  const fill = sanitizeColor(item.fill, 'none');
  const strokeWidth =
    typeof item.stroke_width === 'number' && item.stroke_width > 0 ? item.stroke_width : 2;

  const half = size / 2;
  const transforms = [];

  if (typeof item.rotation_deg === 'number' && item.rotation_deg !== 0) {
    transforms.push(`rotate(${Number(item.rotation_deg.toFixed(2))} ${x} ${y})`);
  }
  if (item.reflection === 'horizontal') {
    transforms.push(`translate(${2 * x} 0) scale(-1 1)`);
  } else if (item.reflection === 'vertical') {
    transforms.push(`translate(0 ${2 * y}) scale(1 -1)`);
  }

  const transformAttr =
    transforms.length > 0 ? ` transform="${escapeXmlAttr(transforms.join(' '))}"` : '';

  const styleAttrs = `fill="${escapeXmlAttr(fill)}" stroke="${escapeXmlAttr(stroke)}" stroke-width="${strokeWidth}"`;

  switch (item.shape) {
    case 'square':
      return `<rect x="${Number((x - half).toFixed(2))}" y="${Number((y - half).toFixed(2))}" width="${size}" height="${size}" ${styleAttrs}${transformAttr} />`;

    case 'rect': {
      const w = typeof item.width === 'number' ? item.width : size;
      const h = typeof item.height === 'number' ? item.height : size * 0.6;
      return `<rect x="${Number((x - w / 2).toFixed(2))}" y="${Number((y - h / 2).toFixed(2))}" width="${w}" height="${h}" ${styleAttrs}${transformAttr} />`;
    }

    case 'circle':
      return `<circle cx="${x}" cy="${y}" r="${Number(half.toFixed(2))}" ${styleAttrs}${transformAttr} />`;

    case 'dot': {
      const r = typeof item.size === 'number' ? item.size / 2 : 4;
      const dotFill = item.fill ? sanitizeColor(item.fill, '#1c1917') : '#1c1917';
      return `<circle cx="${x}" cy="${y}" r="${Number(r.toFixed(2))}" fill="${escapeXmlAttr(dotFill)}" stroke="${escapeXmlAttr(stroke)}" stroke-width="1"${transformAttr} />`;
    }

    case 'triangle': {
      const points = buildRegularPolygonPoints(x, y, half, 3, -90);
      return `<polygon points="${points}" ${styleAttrs}${transformAttr} />`;
    }

    case 'diamond': {
      const points = buildRegularPolygonPoints(x, y, half, 4, -90);
      return `<polygon points="${points}" ${styleAttrs}${transformAttr} />`;
    }

    case 'pentagon': {
      const points = buildRegularPolygonPoints(x, y, half, 5, -90);
      return `<polygon points="${points}" ${styleAttrs}${transformAttr} />`;
    }

    case 'hexagon': {
      const points = buildRegularPolygonPoints(x, y, half, 6, -90);
      return `<polygon points="${points}" ${styleAttrs}${transformAttr} />`;
    }

    case 'star': {
      const outerR = half;
      const innerR = half * 0.45;
      const pts = [];
      for (let i = 0; i < 10; i++) {
        const r = i % 2 === 0 ? outerR : innerR;
        const angleRad = ((-90 + i * 36) * Math.PI) / 180;
        pts.push(
          `${Number((x + r * Math.cos(angleRad)).toFixed(2))},${Number((y + r * Math.sin(angleRad)).toFixed(2))}`
        );
      }
      return `<polygon points="${pts.join(' ')}" ${styleAttrs}${transformAttr} />`;
    }

    case 'arrow': {
      // Arrow pointing up by default at (x, y); rotation_deg rotates it to any direction (0=N, 90=E, 180=S, 270=W)
      const topY = Number((y - half).toFixed(2));
      const botY = Number((y + half).toFixed(2));
      const headY = Number((y - half * 0.25).toFixed(2));
      const leftX = Number((x - half * 0.45).toFixed(2));
      const rightX = Number((x + half * 0.45).toFixed(2));
      return `<g ${styleAttrs}${transformAttr}><line x1="${x}" y1="${botY}" x2="${x}" y2="${topY}" /><polyline points="${leftX},${headY} ${x},${topY} ${rightX},${headY}" fill="none" /></g>`;
    }

    case 'cross': {
      const x1 = Number((x - half).toFixed(2));
      const x2 = Number((x + half).toFixed(2));
      const y1 = Number((y - half).toFixed(2));
      const y2 = Number((y + half).toFixed(2));
      return `<g ${styleAttrs}${transformAttr}><line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" /><line x1="${x}" y1="${y1}" x2="${x}" y2="${y2}" /></g>`;
    }

    case 'line': {
      const x1 = typeof item.x1 === 'number' ? item.x1 : x - half;
      const y1 = typeof item.y1 === 'number' ? item.y1 : y;
      const x2 = typeof item.x2 === 'number' ? item.x2 : x + half;
      const y2 = typeof item.y2 === 'number' ? item.y2 : y;
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" ${styleAttrs}${transformAttr} />`;
    }

    case 'polygon': {
      const pts = Array.isArray(item.points)
        ? item.points.map((p) => `${Number(p[0])},${Number(p[1])}`).join(' ')
        : buildRegularPolygonPoints(x, y, half, 4, -45);
      return `<polygon points="${escapeXmlAttr(pts)}" ${styleAttrs}${transformAttr} />`;
    }

    case 'polyline': {
      const pts = Array.isArray(item.points)
        ? item.points.map((p) => `${Number(p[0])},${Number(p[1])}`).join(' ')
        : `${x - half},${y} ${x},${y - half} ${x + half},${y}`;
      return `<polyline points="${escapeXmlAttr(pts)}" ${styleAttrs}${transformAttr} />`;
    }

    case 'arc': {
      const r = half;
      const d = `M ${Number((x - r).toFixed(2))} ${y} A ${r} ${r} 0 0 1 ${Number((x + r).toFixed(2))} ${y}`;
      return `<path d="${d}" ${styleAttrs}${transformAttr} />`;
    }

    default:
      throw new Error(`Unsupported figural shape "${item.shape}".`);
  }
}

const SHAPE_LABEL_ID = Object.freeze({
  square: 'persegi',
  rect: 'persegi panjang',
  circle: 'lingkaran',
  dot: 'titik',
  triangle: 'segitiga',
  diamond: 'belah ketupat',
  pentagon: 'segilima',
  hexagon: 'segienam',
  star: 'bintang',
  arrow: 'panah',
  cross: 'silang',
  line: 'garis',
  polygon: 'poligon',
  polyline: 'garis patah',
  arc: 'busur'
});

function describePositionZone(x, y) {
  const horiz = x < 38 ? 'kiri' : x > 62 ? 'kanan' : 'tengah';
  const vert = y < 38 ? 'atas' : y > 62 ? 'bawah' : 'tengah';
  if (horiz === 'tengah' && vert === 'tengah') return 'tengah';
  if (horiz === 'tengah') return vert;
  if (vert === 'tengah') return horiz;
  return `${horiz}-${vert}`;
}

function normalizeDeg(deg) {
  const mod = ((Math.round(deg) % 360) + 360) % 360;
  return mod;
}

function describeArrowDirection(deg) {
  const norm = normalizeDeg(deg);
  const dirs = {
    0: 'ke atas',
    45: 'ke kanan-atas',
    90: 'ke kanan',
    135: 'ke kanan-bawah',
    180: 'ke bawah',
    225: 'ke kiri-bawah',
    270: 'ke kiri',
    315: 'ke kiri-atas'
  };
  return dirs[norm] || `mengarah ${norm}°`;
}

function isDarkOrFilled(fill) {
  if (typeof fill !== 'string') return false;
  const f = fill.trim().toLowerCase();
  return f !== '' && f !== 'none' && f !== 'transparent' && f !== '#ffffff' && f !== '#fff' && f !== 'white';
}

function describeShapeListKeyFree(shapes) {
  if (!Array.isArray(shapes) || shapes.length === 0) {
    return 'kotak kosong (tanda tanya)';
  }

  const dots = [];
  const otherDescriptions = [];

  for (const item of shapes) {
    if (!item || typeof item !== 'object') continue;
    const x = typeof item.x === 'number' && Number.isFinite(item.x) ? item.x : 50;
    const y = typeof item.y === 'number' && Number.isFinite(item.y) ? item.y : 50;
    const zone = describePositionZone(x, y);

    if (item.shape === 'dot') {
      dots.push(zone);
      continue;
    }

    const baseName = SHAPE_LABEL_ID[item.shape] || String(item.shape || 'bentuk');
    const details = [];

    if (item.shape === 'arrow') {
      const rot = typeof item.rotation_deg === 'number' && Number.isFinite(item.rotation_deg) ? item.rotation_deg : 0;
      details.push(describeArrowDirection(rot));
      if (zone !== 'tengah') details.push(`di ${zone}`);
    } else if (item.shape === 'line') {
      const x1 = typeof item.x1 === 'number' ? item.x1 : x - 18;
      const y1 = typeof item.y1 === 'number' ? item.y1 : y;
      const x2 = typeof item.x2 === 'number' ? item.x2 : x + 18;
      const y2 = typeof item.y2 === 'number' ? item.y2 : y;
      const dx = Math.abs(x2 - x1);
      const dy = Math.abs(y2 - y1);
      if (dy <= 2 && dx > 2) details.push('horizontal');
      else if (dx <= 2 && dy > 2) details.push('vertikal');
      else details.push('diagonal');
      const midZone = describePositionZone((x1 + x2) / 2, (y1 + y2) / 2);
      if (midZone !== 'tengah') details.push(`di ${midZone}`);
    } else {
      if (isDarkOrFilled(item.fill)) {
        details.push('terisi gelap');
      }
      details.push(`di ${zone}`);
      if (typeof item.rotation_deg === 'number' && Number.isFinite(item.rotation_deg)) {
        const norm = normalizeDeg(item.rotation_deg);
        if (norm !== 0) {
          details.push(`rotasi ${norm}°`);
        }
      }
    }

    if (item.reflection === 'horizontal') {
      details.push('cermin horizontal');
    } else if (item.reflection === 'vertical') {
      details.push('cermin vertikal');
    }

    otherDescriptions.push(details.length > 0 ? `${baseName} (${details.join(', ')})` : baseName);
  }

  if (dots.length === 1) {
    otherDescriptions.push(`1 titik di ${dots[0]}`);
  } else if (dots.length > 1) {
    otherDescriptions.push(`${dots.length} titik di ${dots.join(', ')}`);
  }

  return otherDescriptions.join('; ');
}

/**
 * Generates a deterministic, 100% key-free Indonesian visual description directly from
 * a structured geometry specification (`figure.spec` or option `figure_spec`).
 * Strictly reads only geometric primitives and NEVER reads answer keys or explanations (G-005).
 *
 * @param {object|Array<object>} figureOrSpec
 * @param {{ prefix?: string }} [options]
 * @returns {string}
 */
export function describeFiguralSpecKeyFree(figureOrSpec, options = {}) {
  const prefix = typeof options.prefix === 'string' && options.prefix.trim() ? `${options.prefix.trim()}: ` : '';
  if (!figureOrSpec || typeof figureOrSpec !== 'object') {
    return `${prefix}Gambar geometris figural`;
  }

  const spec =
    !Array.isArray(figureOrSpec) && figureOrSpec.type === 'svg' && 'spec' in figureOrSpec
      ? figureOrSpec.spec
      : figureOrSpec;

  if (Array.isArray(spec)) {
    return `${prefix}${describeShapeListKeyFree(spec)}`;
  }

  if (Array.isArray(spec.panels)) {
    const layoutLabel =
      spec.layout === 'grid-2x2'
        ? 'Matriks 2x2'
        : spec.layout === 'grid-3x3'
          ? 'Matriks 3x3'
          : spec.layout === 'single' || spec.panels.length === 1
            ? 'Panel tunggal'
            : `Barisan ${spec.panels.length} panel`;

    const panelTexts = spec.panels.map((panel, idx) => {
      const rawLabel =
        typeof panel?.label === 'string' && panel.label.trim() ? panel.label.trim() : `Panel ${idx + 1}`;
      const shapeList = panel?.shapes || panel?.elements || [];
      return `${rawLabel}: ${describeShapeListKeyFree(shapeList)}`;
    });

    return `${prefix}${layoutLabel} — ${panelTexts.join(' | ')}`;
  }

  if (Array.isArray(spec.shapes)) {
    return `${prefix}${describeShapeListKeyFree(spec.shapes)}`;
  }

  return `${prefix}Gambar geometris figural`;
}

/**
 * Generates a deterministic, key-free Indonesian visual description for an option's figure (G-005).
 *
 * @param {object} option
 * @returns {string}
 */
export function describeOptionVisualKeyFree(option) {
  if (!option || typeof option !== 'object') return 'Pilihan visual';
  const optId = option.option_id || option.id || '';
  const prefix = optId ? `Pilihan ${optId}` : 'Pilihan visual';
  if (option.figure_spec !== null && option.figure_spec !== undefined) {
    return describeFiguralSpecKeyFree(option.figure_spec, { prefix });
  }
  if (typeof option.text === 'string' && option.text.trim()) {
    return `${prefix}: ${option.text.trim()}`;
  }
  return prefix;
}

/**
 * Programmatically builds a clean, deterministic SVG string from a structured geometry
 * `figure.spec` (or `figure` wrapper `{ type: 'svg', spec: ... }`).
 * Throws an Error if the spec is malformed or contains unsafe payloads.
 *
 * @param {object|Array<object>} figureOrSpec
 * @param {{ ariaLabel?: string }} [renderOptions]
 * @returns {string} Validated SVG markup string
 */
export function renderFiguralSpecToSvgString(figureOrSpec, renderOptions = {}) {
  if (!figureOrSpec || typeof figureOrSpec !== 'object') {
    throw new Error('Figural renderer error: figure specification must be a non-null object or array.');
  }

  const spec =
    !Array.isArray(figureOrSpec) && figureOrSpec.type === 'svg' && 'spec' in figureOrSpec
      ? figureOrSpec.spec
      : figureOrSpec;

  const specErrors = validateGeometrySpec(spec, 'figure.spec');
  if (specErrors.length > 0) {
    throw new Error(`Figural renderer rejected spec: ${specErrors.join('; ')}`);
  }

  const ariaLabel =
    typeof renderOptions?.ariaLabel === 'string' && renderOptions.ariaLabel.trim()
      ? renderOptions.ariaLabel.trim()
      : describeFiguralSpecKeyFree(spec);
  const safeAriaAttr = escapeXmlAttr(ariaLabel);

  // Case 1: Simple array of shapes in a single 100x100 viewport
  if (Array.isArray(spec)) {
    const inner = spec.map(renderShapeToSvgElement).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" role="img" aria-label="${safeAriaAttr}">${inner}</svg>`;
  }

  // Case 2: Multi-panel layout (e.g. serial sequence of 3-4 frames, analogy pairs, or 2x2 / 3x3 matrix)
  if (Array.isArray(spec.panels)) {
    const panels = spec.panels;
    const cellSize = 100;
    const gap = 12;
    const isGrid = spec.layout === 'grid-2x2' || spec.layout === 'grid-3x3';
    const cols = spec.layout === 'grid-2x2' ? 2 : spec.layout === 'grid-3x3' ? 3 : panels.length;
    const rows = isGrid ? Math.ceil(panels.length / cols) : 1;

    const totalWidth = cols * cellSize + (cols - 1) * gap;
    const totalHeight = rows * cellSize + (rows - 1) * gap;

    const panelGroups = [];
    for (let i = 0; i < panels.length; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const offsetX = col * (cellSize + gap);
      const offsetY = row * (cellSize + gap);
      const shapeList = panels[i].shapes || panels[i].elements || [];
      const panelShapes = shapeList.map(renderShapeToSvgElement).join('');
      const frameBorder = `<rect x="2" y="2" width="96" height="96" fill="#ffffff" stroke="#a8a29e" stroke-width="1.5" />`;
      const labelMarkup =
        typeof panels[i].label === 'string' && panels[i].label.trim()
          ? `<text x="8" y="15" font-size="9" font-family="monospace" fill="#57534e">${escapeXmlAttr(panels[i].label.trim())}</text>`
          : '';
      panelGroups.push(
        `<g transform="translate(${offsetX} ${offsetY})">${frameBorder}${labelMarkup}${panelShapes}</g>`
      );
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${totalHeight}" role="img" aria-label="${safeAriaAttr}">${panelGroups.join('')}</svg>`;
  }

  // Case 3: Object with a single `shapes` array
  if (Array.isArray(spec.shapes)) {
    const inner = spec.shapes.map(renderShapeToSvgElement).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" role="img" aria-label="${safeAriaAttr}">${inner}</svg>`;
  }

  throw new Error('Figural renderer error: spec must be a shape array or an object with "shapes" or "panels".');
}

/**
 * Programmatically renders an option's visual figure into a sanitized SVG string.
 * Prefers structured geometry in `option.figure_spec`; falls back to `sanitizeSvgString(option.image_svg)`
 * if `image_svg` is provided. Returns `null` for text-only options.
 *
 * @param {object} option
 * @returns {string|null}
 */
export function renderOptionVisualSvg(option) {
  if (!option || typeof option !== 'object') return null;
  if (option.figure_spec !== null && option.figure_spec !== undefined) {
    const rawSvg = renderFiguralSpecToSvgString(option.figure_spec, {
      ariaLabel: describeOptionVisualKeyFree(option)
    });
    return sanitizeSvgString(rawSvg);
  }
  if (typeof option.image_svg === 'string' && option.image_svg.trim()) {
    return sanitizeSvgString(option.image_svg);
  }
  return null;
}

/**
 * Sanitizes an SVG string against the strict element & attribute whitelist (GATE3_TECH_SPEC.md §9).
 * Rejects (throws an Error) if any forbidden element (`script`, `foreignObject`, etc.),
 * inline event handler (`on*`), or external `href` is found.
 *
 * @param {string} rawSvg
 * @returns {string} Sanitized SVG string
 */
export function sanitizeSvgString(rawSvg) {
  if (typeof rawSvg !== 'string' || !rawSvg.trim()) {
    throw new Error('SVG sanitizer error: input must be a non-empty SVG string.');
  }

  const securityErrors = inspectUnsafeSvgContent(rawSvg, 'SVG');
  if (securityErrors.length > 0) {
    throw new Error(`SVG sanitizer rejected unsafe SVG: ${securityErrors.join('; ')}`);
  }

  // Extract all tag names and verify every tag is in SVG_ELEMENT_WHITELIST
  const tagRegex = /<\/?([a-zA-Z0-9:_-]+)\b[^>]*>/g;
  let match;
  let foundSvgRoot = false;

  while ((match = tagRegex.exec(rawSvg)) !== null) {
    const tagName = match[1].toLowerCase();
    if (tagName === 'svg') foundSvgRoot = true;
    if (!SVG_ELEMENT_WHITELIST.has(tagName)) {
      throw new Error(
        `SVG sanitizer rejected non-whitelisted element <${tagName}>. Allowed: ${Array.from(SVG_ELEMENT_WHITELIST).join(', ')}.`
      );
    }
  }

  if (!foundSvgRoot) {
    throw new Error('SVG sanitizer error: missing root <svg> element.');
  }

  return rawSvg.trim();
}
