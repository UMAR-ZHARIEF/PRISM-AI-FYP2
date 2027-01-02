// Shared rules for the attention charts (plan section 10). Pure helpers only:
// no React, no fetch. The chart components (B3, B4, B5) and their tests read
// these so every chart works out shares, colours and gaps the same way.
//
// The feeling merge rule (user decision, refresh report section 2): readings
// are counted by lowercase label. 'Happy' and 'happy' are one slice,
// 'Worried' and 'worried' one, 'Neutral' and 'neutral' one. Rows that carry
// engagement_state 'no_face' and rows with a missing emotion go to the grey
// no-face bucket and never to a feeling. One bucket per lowercase label, up
// to the twelve labels the data holds; there is no "other" group.

// The grey no-face bucket key. Matches the engagement_state value the edge
// writes for readings where the camera saw nobody for 60 seconds.
export const NO_FACE_KEY = 'no_face';

// Paper grey for the no-face slice, fixed like the Reports page colours.
export const NO_FACE_COLOR = '#B3A995';

// The three-part share bar (attentive green, disengaged red, no face grey),
// the same fixed colours the Reports page uses.
export const STATE_COLORS = {
  attentive: '#4FA764',
  disengaged: '#E04A3F',
  [NO_FACE_KEY]: NO_FACE_COLOR,
};

// The attentive set, verbatim from the edge model's rule
// (ai-service/edge/face_recognition.py ATTENTIVE_EMOTIONS): neutral counts
// as attentive, and the page says so. Everything else is disengaged, which
// makes the rule binary the same way the edge is binary.
export const ATTENTIVE_LABELS = ['focused', 'happy', 'neutral', 'excited', 'serious', 'thinking'];
export const DISENGAGED_LABELS = ['upset', 'worried', 'sad', 'angry', 'fear', 'disgust'];

// Calm tones for the attentive side, warm tones for the disengaged side
// (plan 7.2). One fixed colour per lowercase label, from the project palette
// plus two pale tints so all twelve slices stay distinguishable.
export const FEELING_COLORS = {
  focused: '#4FA764',
  happy: '#6FBF8B',
  neutral: '#7FA8CF',
  excited: '#2F75C9',
  serious: '#225BA0',
  thinking: '#3F8552',
  upset: '#B83A30',
  worried: '#E04A3F',
  sad: '#8C5A3C',
  angry: '#EA8534',
  fear: '#D9AC2D',
  disgust: '#F2C744',
};

// Warm clay for a label outside the known twelve (no "other" group exists,
// so an unknown label keeps its own slice and needs a colour too).
const UNKNOWN_FEELING_COLOR = '#B3764C';

const ATTENTIVE_SET = new Set(ATTENTIVE_LABELS);
const KNOWN_LABELS = new Set([...ATTENTIVE_LABELS, ...DISENGAGED_LABELS]);

// Lowercase and trim a feeling label; null for a blank one. This is the one
// spelling every bucket key uses, so 'Happy' and 'happy' can never split.
export function normaliseEmotion(label) {
  if (label == null) return null;
  const key = String(label).trim().toLowerCase();
  return key ? key : null;
}

// True when the label counts as attentive under the edge's rule. Null and
// unknown labels are not attentive; the edge's rule is binary.
export function groupAttentive(label) {
  const key = normaliseEmotion(label);
  return key != null && ATTENTIVE_SET.has(key);
}

// Fixed slice colour for a lowercase feeling label, or the grey when the
// label is the no-face bucket itself.
export function colorForFeeling(label) {
  const key = normaliseEmotion(label);
  if (key === NO_FACE_KEY) return NO_FACE_COLOR;
  return FEELING_COLORS[key] || UNKNOWN_FEELING_COLOR;
}

function makeBucket(key, readings, group) {
  return { key, label: key, readings, group, color: colorForFeeling(key) };
}

// Count reading rows into feeling buckets. rows are engagement_records rows
// carrying at least { emotion, engagement_state }. Rules applied, in order:
// 1. A row with engagement_state 'no_face' or a missing or blank emotion is
//    a no-face reading. Its stored emotion is carried over from before the
//    face went away, so it is never a measured feeling.
// 2. Every other row lands in its lowercase bucket ('Happy' and 'happy'
//    merge; same for every casing pair).
// 3. Unknown labels keep their own lowercase bucket in the disengaged group
//    (the edge's rule is binary), in first-seen order. No "other" group.
// Returns slices only for labels with readings, attentive labels in the
// edge's order first, then disengaged, then the grey no-face slice last.
export function feelBuckets(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const counts = new Map();
  let noFace = 0;

  for (const row of list) {
    if (!row) continue;
    const state = typeof row.engagement_state === 'string' ? row.engagement_state.trim().toLowerCase() : '';
    const emotion = row.emotion;
    if (state === NO_FACE_KEY || emotion == null || String(emotion).trim() === '') {
      noFace += 1;
      continue;
    }
    const key = normaliseEmotion(emotion);
    if (!key) {
      noFace += 1;
      continue;
    }
    counts.set(key, (counts.get(key) || 0) + 1);
  }

  const buckets = [];
  for (const key of ATTENTIVE_LABELS) {
    if (counts.get(key)) buckets.push(makeBucket(key, counts.get(key), 'attentive'));
  }
  for (const key of DISENGAGED_LABELS) {
    if (counts.get(key)) buckets.push(makeBucket(key, counts.get(key), 'disengaged'));
  }
  for (const key of counts.keys()) {
    if (!KNOWN_LABELS.has(key)) buckets.push(makeBucket(key, counts.get(key), 'disengaged'));
  }
  if (noFace > 0) {
    buckets.push({ key: NO_FACE_KEY, label: 'No face', readings: noFace, group: NO_FACE_KEY, color: NO_FACE_COLOR });
  }
  return buckets;
}

// Minutes-of-day from a clock string ('08:05' or '08:05:30') or a number.
// Null when it cannot be read.
function parseClock(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.min(1440, Math.round(value)));
  }
  const m = typeof value === 'string' && /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(value.trim());
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours > 24 || minutes > 59) return null;
  return Math.min(1440, hours * 60 + minutes);
}

function fmtClock(totalMinutes) {
  const clamped = Math.max(0, Math.min(1440, Math.round(totalMinutes)));
  const hours = Math.floor(clamped / 60);
  const minutes = clamped % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

// Fill the step grid of the day timeline (plan 7.4). points are the route's
// buckets that have readings, each carrying a start clock ('HH:MM'). The
// result is one row per step from the first step (or options.from) to the
// last step plus one step (or options.to), so:
//   a step with readings keeps its fields and gains gap: false;
//   a step without readings carries gap: true and null shares, never zeros;
//   nothing is drawn before the first reading or after the last.
// options: { minutes (default 5), from, to } where from and to are
// minutes-of-day numbers or clock strings. At most one day of steps is
// returned, whatever the bounds say.
export function fillGaps(points, options = {}) {
  const minutes = Number(options.minutes) > 0 ? Math.round(Number(options.minutes)) : 5;
  const rows = (Array.isArray(points) ? points : [])
    .map(function parse(row) {
      if (!row) return null;
      const start = parseClock(row.start);
      return start == null ? null : { row, start };
    })
    .filter(Boolean)
    .sort(function byStart(a, b) { return a.start - b.start; });

  if (rows.length === 0) return [];

  const first = options.from != null ? parseClock(options.from) : rows[0].start;
  const last = options.to != null ? parseClock(options.to) : rows[rows.length - 1].start + minutes;
  if (first == null || last == null || last <= first) return rows.map(function keep(r) { return { ...r.row, gap: false }; });

  const byStart = new Map(rows.map(function index(r) { return [r.start, r.row]; }));
  const maxSteps = Math.ceil(1440 / minutes);
  const out = [];
  for (let t = first; t < last && out.length < maxSteps; t += minutes) {
    const row = byStart.get(t);
    if (row) {
      out.push({ ...row, gap: false });
    } else {
      out.push({
        start: fmtClock(t),
        end: fmtClock(Math.min(t + minutes, 1440)),
        gap: true,
        students: null,
        readings: null,
        attentive_pct: null,
        disengaged_pct: null,
        no_face_pct: null,
      });
    }
  }
  return out;
}

// ISO date (YYYY-MM-DD) of a Date in local time, the helper the pages use.
function isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// The window of calendar days ending on endDate, oldest first: the 14-day
// list the trend line walks so days without data exist as slots for the
// line to break on. count defaults to 14. An unreadable endDate gives [].
export function dayWindow(endDate, count = 14) {
  const end = new Date(`${String(endDate)}T00:00:00`);
  if (Number.isNaN(end.getTime())) return [];
  const n = Math.max(1, Math.round(Number(count) || 14));
  const out = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(end);
    d.setDate(d.getDate() - i);
    out.push(isoDate(d));
  }
  return out;
}

// The share colour rule, unchanged from today's page: above 70 green,
// 40 to 70 yellow, below 40 red. Null when no share can be worked out.
export function toneForPct(pct) {
  if (pct == null) return null;
  if (pct > 70) return 'green';
  if (pct >= 40) return 'yellow';
  return 'red';
}

// The same rule as a fixed hex, for SVG strokes and fills.
export function shareColor(pct) {
  const tone = toneForPct(pct);
  if (tone === 'green') return STATE_COLORS.attentive;
  if (tone === 'yellow') return '#F2C744';
  if (tone === 'red') return STATE_COLORS.disengaged;
  return null;
}

// Class label with the year first (plan 7.5): 'Year 3 Bestari', never the
// name alone when the year is known. Falls back to the name alone when the
// year is missing from the data, and to 'Unknown class' when neither exists.
export function classLabel(yearNum, name) {
  const label = typeof name === 'string' ? name.trim() : '';
  const year = Number(yearNum);
  if (Number.isFinite(year) && year > 0) return `Year ${year}${label ? ` ${label}` : ''}`;
  return label || 'Unknown class';
}

// Small-group flag (plan honesty rule 4): a group under 10 students is
// marked small. A missing count is not a group size, so it is not small.
export function isSmallGroup(count) {
  if (count == null || count === '') return false;
  const n = Number(count);
  return Number.isFinite(n) && n < 10;
}

// Conservative plot width used when the chart wrapper has not been measured
// yet (first paint, width 0, or a missing width).
const FALLBACK_PLOT_WIDTH_PX = 300;

// Chart margins of the three attention charts. The right margin holds half of
// the widest x tick label so the last label stays whole inside the card: an
// "HH:MM" label is 36.3 px wide (half 18.2) and a "Mon 21" label up to
// 43.6 px (half 21.8). The left margin is 0 on both kinds.
export const INTRADAY_CHART_MARGIN = { top: 12, right: 24, bottom: 0, left: 0 };
export const DATE_CHART_MARGIN = { top: 12, right: 28, bottom: 0, left: 0 };

// One x tick label's width at 12 px plus air. The rendered DOM box is 36.31 px
// for "HH:MM" and 43.56 px for "Wed 9", so both keep several pixels of air.
export const HOUR_TICK_LABEL_PX = 42;
export const DATE_TICK_LABEL_PX = 52;

// Overhead between the measured wrapper width (useChartWidth measures the
// chart div, y axis and margins included) and the width the x axis really
// has for its labels: the right margin, the YAxis with its five "NN%" labels
// at 12 px (about 60 px) and 2 px of air. Intraday: 24 + 60 + 2 = 86.
// Date charts: 28 + 60 + 2 = 90. Fitting ticks to the raw wrapper width
// overestimated the axis by this much and let the 390 px intraday labels
// overlap by 1.47 px.
export const INTRADAY_AXIS_OVERHEAD_PX = 86;
export const DATE_AXIS_OVERHEAD_PX = 90;

// Width the x axis has for its tick labels inside a measured wrapper width:
// the wrapper width less the axis overhead for that chart. 0 when nothing has
// been measured yet, which makes fitAxisTicks use its own fallback width.
export function plotWidthFor(wrapperWidthPx, overheadPx) {
  const width = Number(wrapperWidthPx);
  if (!Number.isFinite(width) || width <= 0) return 0;
  const overhead = Number(overheadPx) > 0 ? Number(overheadPx) : 0;
  return Math.max(0, width - overhead);
}

// Axis ticks that never touch (wave of 2027-01-01). values are the axis tick
// values in order, plotWidthPx the width of the axis and labelWidthPx one
// label's width at 12 px plus air. Returns a subset of values, in order, whose
// kept neighbours are always at least labelWidthPx apart: fewer labels is
// right, two touching labels is wrong. Rule: evenly spread the values across
// the axis, allow maxLabels = floor(plotWidthPx / labelWidthPx) (at least 2),
// keep every step-th value from index 0, then drop trailing ticks that would
// touch the one before (and when only the first is left, add the last value
// only if it clears the same rule). Empty list gives []; a missing or zero
// plot width falls back to 300 px.
export function fitAxisTicks(values, plotWidthPx, labelWidthPx) {
  const list = Array.isArray(values) ? values : [];
  const count = list.length;
  if (count === 0) return [];
  if (count === 1) return [list[0]];

  const width = Number(plotWidthPx) > 0 ? Number(plotWidthPx) : FALLBACK_PLOT_WIDTH_PX;
  const labelWidth = Number(labelWidthPx) > 0 ? Number(labelWidthPx) : 36;
  // Even spacing of the values across the axis, the position a category
  // axis gives each tick.
  const spacing = width / (count - 1);
  const maxLabels = Math.max(2, Math.floor(width / labelWidth));
  const step = Math.max(1, Math.ceil(count / maxLabels));

  const indices = [];
  for (let i = 0; i < count; i += step) indices.push(i);

  // Never keep two labels that would touch: drop the trailing tick while its
  // gap to the one before is under the label width.
  while (
    indices.length > 1
    && (indices[indices.length - 1] - indices[indices.length - 2]) * spacing < labelWidth
  ) {
    indices.pop();
  }

  // Nothing kept beyond the first: the last value joins only if it clears
  // the rule against the first.
  if (indices.length === 1 && (count - 1) * spacing >= labelWidth) {
    indices.push(count - 1);
  }

  return indices.map(function keep(i) { return list[i]; });
}
