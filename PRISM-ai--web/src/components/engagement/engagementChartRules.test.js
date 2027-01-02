import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NO_FACE_KEY,
  NO_FACE_COLOR,
  ATTENTIVE_LABELS,
  DISENGAGED_LABELS,
  normaliseEmotion,
  groupAttentive,
  colorForFeeling,
  feelBuckets,
  fillGaps,
  dayWindow,
  toneForPct,
  shareColor,
  classLabel,
  isSmallGroup,
  fitAxisTicks,
  plotWidthFor,
  INTRADAY_AXIS_OVERHEAD_PX,
  DATE_AXIS_OVERHEAD_PX,
  INTRADAY_CHART_MARGIN,
  DATE_CHART_MARGIN,
  HOUR_TICK_LABEL_PX,
  DATE_TICK_LABEL_PX,
} from './engagementChartRules.js';

test('normaliseEmotion trims, lowercases and empties to null', () => {
  assert.equal(normaliseEmotion(' Happy '), 'happy');
  assert.equal(normaliseEmotion('Worried'), 'worried');
  assert.equal(normaliseEmotion('NEUTRAL'), 'neutral');
  assert.equal(normaliseEmotion(null), null);
  assert.equal(normaliseEmotion(undefined), null);
  assert.equal(normaliseEmotion('   '), null);
});

test('groupAttentive follows the edge sets, casing blind', () => {
  for (const label of ATTENTIVE_LABELS) {
    assert.equal(groupAttentive(label), true, label);
    assert.equal(groupAttentive(label.toUpperCase()), true, label);
  }
  for (const label of DISENGAGED_LABELS) {
    assert.equal(groupAttentive(label), false, label);
    assert.equal(groupAttentive(label.toUpperCase()), false, label);
  }
  assert.equal(groupAttentive(null), false);
  assert.equal(groupAttentive('mystery'), false);
});

test('Happy and happy are one bucket, Worried and worried one', () => {
  const buckets = feelBuckets([
    { emotion: 'Happy', engagement_state: 'face' },
    { emotion: 'happy', engagement_state: 'face' },
    { emotion: 'HAPPY', engagement_state: 'face' },
    { emotion: 'Worried', engagement_state: 'face' },
    { emotion: 'worried', engagement_state: 'face' },
  ]);
  const happy = buckets.find((b) => b.key === 'happy');
  const worried = buckets.find((b) => b.key === 'worried');
  assert.equal(happy.readings, 3);
  assert.equal(happy.group, 'attentive');
  assert.equal(worried.readings, 2);
  assert.equal(worried.group, 'disengaged');
  assert.equal(buckets.filter((b) => b.key === NO_FACE_KEY).length, 0);
});

test('no_face rows and NULL-emotion rows go to the grey bucket, never a feeling', () => {
  const buckets = feelBuckets([
    { emotion: 'Happy', engagement_state: 'no_face' },
    { emotion: 'happy', engagement_state: 'no_face' },
    { emotion: null, engagement_state: 'face' },
    { emotion: undefined, engagement_state: 'face' },
    { engagement_state: 'face' },
    { emotion: '   ', engagement_state: 'face' },
    { emotion: 'neutral', engagement_state: 'face' },
  ]);
  const noFace = buckets.find((b) => b.key === NO_FACE_KEY);
  assert.equal(noFace.readings, 6);
  assert.equal(noFace.color, NO_FACE_COLOR);
  const neutral = buckets.find((b) => b.key === 'neutral');
  assert.equal(neutral.readings, 1);
  assert.equal(buckets.find((b) => b.key === 'happy'), undefined);
});

test('one bucket per lowercase label, up to 12, no other group', () => {
  const rows = [
    'Focused', 'happy', 'Neutral', 'EXCITED', 'Serious', 'thinking',
    'upset', 'Worried', 'SAD', 'Angry', 'fear', 'DISGUST',
  ].map((emotion) => ({ emotion, engagement_state: 'face' }));
  const buckets = feelBuckets(rows);
  assert.equal(buckets.length, 12);
  const keys = new Set(buckets.map((b) => b.key));
  assert.equal(keys.size, 12);
  assert.equal(buckets.every((b) => b.label === b.label.toLowerCase()), true);
  assert.equal(buckets.some((b) => b.key === 'other'), false);
});

test('unknown labels keep their own lowercase bucket, no other group', () => {
  const buckets = feelBuckets([{ emotion: 'Curious', engagement_state: 'face' }]);
  const curious = buckets.find((b) => b.key === 'curious');
  assert.equal(curious.readings, 1);
  assert.equal(curious.group, 'disengaged');
  assert.equal(buckets.some((b) => b.key === 'other'), false);
});

test('feelBuckets returns no grey slice on a day with none', () => {
  const buckets = feelBuckets([{ emotion: 'focused', engagement_state: 'face' }]);
  assert.deepEqual(buckets.map((b) => b.key), ['focused']);
});

test('fillGaps draws blank gaps between readings, never zeros', () => {
  const steps = fillGaps([
    { start: '08:05', end: '08:10', students: 6, readings: 30, attentive_pct: 72, disengaged_pct: 20, no_face_pct: 8 },
    { start: '08:20', end: '08:25', students: 5, readings: 24, attentive_pct: 60, disengaged_pct: 30, no_face_pct: 10 },
  ], { minutes: 5 });
  assert.equal(steps.length, 4);
  assert.deepEqual(steps.map((s) => s.start), ['08:05', '08:10', '08:15', '08:20']);
  const gap = steps[1];
  assert.equal(gap.gap, true);
  assert.equal(gap.attentive_pct, null);
  assert.equal(gap.readings, null);
  assert.equal(gap.end, '08:15');
  const real = steps[3];
  assert.equal(real.gap, false);
  assert.equal(real.attentive_pct, 60);
  assert.equal(real.end, '08:25');
});

test('fillGaps draws nothing before the first reading or after the last', () => {
  const steps = fillGaps([
    { start: '08:05', students: 6, readings: 30, attentive_pct: 72 },
    { start: '08:20', students: 5, readings: 24, attentive_pct: 60 },
  ], { minutes: 5 });
  assert.equal(steps[0].start, '08:05');
  assert.equal(steps[steps.length - 1].start, '08:20');
});

test('fillGaps honours from and to bounds when given', () => {
  const steps = fillGaps([
    { start: '08:05', students: 6, readings: 30, attentive_pct: 72 },
  ], { minutes: 5, from: '08:00', to: '08:15' });
  assert.deepEqual(steps.map((s) => s.start), ['08:00', '08:05', '08:10']);
  assert.equal(steps[0].gap, true);
  assert.equal(steps[1].gap, false);
});

test('fillGaps on an empty or unreadable list is empty', () => {
  assert.deepEqual(fillGaps([]), []);
  assert.deepEqual(fillGaps([{ start: 'nope' }]), []);
});

test('dayWindow lists the days ending on the chosen date, oldest first', () => {
  const days = dayWindow('2026-12-29', 14);
  assert.equal(days.length, 14);
  assert.equal(days[0], '2026-12-16');
  assert.equal(days[13], '2026-12-29');
  assert.deepEqual(dayWindow('not-a-date', 14), []);
});

test('toneForPct and shareColor follow the 70/40 rule', () => {
  assert.equal(toneForPct(71), 'green');
  assert.equal(toneForPct(70), 'yellow');
  assert.equal(toneForPct(40), 'yellow');
  assert.equal(toneForPct(39), 'red');
  assert.equal(toneForPct(null), null);
  assert.equal(shareColor(80), '#4FA764');
  assert.equal(shareColor(50), '#F2C744');
  assert.equal(shareColor(10), '#E04A3F');
  assert.equal(shareColor(null), null);
});

test('classLabel puts the year first and never loses the name', () => {
  assert.equal(classLabel(3, 'Bestari'), 'Year 3 Bestari');
  assert.equal(classLabel('6', 'Amanah'), 'Year 6 Amanah');
  assert.equal(classLabel(null, 'Bestari'), 'Bestari');
  assert.equal(classLabel(2, ''), 'Year 2');
  assert.equal(classLabel(null, null), 'Unknown class');
});

test('isSmallGroup marks groups under 10 students', () => {
  assert.equal(isSmallGroup(9), true);
  assert.equal(isSmallGroup(10), false);
  assert.equal(isSmallGroup(1), true);
  assert.equal(isSmallGroup(null), false);
});

test('colorForFeeling is fixed per label and grey for no face', () => {
  assert.equal(colorForFeeling('happy'), '#6FBF8B');
  assert.equal(colorForFeeling('Happy'), '#6FBF8B');
  assert.equal(colorForFeeling(NO_FACE_KEY), NO_FACE_COLOR);
  assert.equal(colorForFeeling('mystery'), '#B3764C');
});

// The x tick fitter (wave of 2027-01-01): no two kept tick labels may touch.
const HOURS = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`);

// True when every pair of neighbouring kept ticks sits at least labelWidthPx
// apart on an axis of plotWidthPx (even spacing of the source list).
function ticksClear(values, kept, plotWidthPx, labelWidthPx) {
  if (kept.length < 2) return true;
  const spacing = plotWidthPx / (values.length - 1);
  const indexOf = (v) => values.indexOf(v);
  for (let i = 1; i < kept.length; i += 1) {
    const gap = (indexOf(kept[i]) - indexOf(kept[i - 1])) * spacing;
    if (gap < labelWidthPx) return false;
  }
  return true;
}

test('fitAxisTicks on an empty list returns an empty list', () => {
  assert.deepEqual(fitAxisTicks([], 330, 36), []);
  assert.deepEqual(fitAxisTicks(null, 330, 36), []);
  assert.deepEqual(fitAxisTicks(undefined, 330, 36), []);
});

test('fitAxisTicks keeps at most 9 of 24 hour labels at 330 px and none touch', () => {
  const kept = fitAxisTicks(HOURS, 330, 36);
  assert.ok(kept.length > 0);
  assert.ok(kept.length <= 9, `kept ${kept.length} labels`);
  assert.equal(ticksClear(HOURS, kept, 330, 36), true);
  // Every kept value is one of the originals, in order.
  const idx = kept.map((v) => HOURS.indexOf(v));
  assert.equal(idx.every((i) => i >= 0), true);
  assert.equal(idx.every((i, k) => k === 0 || i > idx[k - 1]), true);
});

test('fitAxisTicks keeps all 4 day labels at 400 px with 52 px labels', () => {
  const days = ['Wed 16', 'Thu 17', 'Fri 18', 'Sat 19'];
  assert.deepEqual(fitAxisTicks(days, 400, 52), days);
  assert.equal(ticksClear(days, days, 400, 52), true);
});

test('fitAxisTicks drops a trailing tick that would touch the one before it', () => {
  // 60 px axis, 50 px labels: the step list would keep index 0 and 3, but
  // 3 * (60 / 4) = 45 px is under 50, so index 3 is dropped and the last
  // value joins only because its 60 px gap clears the rule.
  const values = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(fitAxisTicks(values, 60, 50), ['a', 'e']);
  assert.equal(ticksClear(values, fitAxisTicks(values, 60, 50), 60, 50), true);
  // 40 px is narrower than one label: nothing clears the rule, so one tick
  // is kept and no two labels can touch.
  assert.deepEqual(fitAxisTicks(values, 40, 50), ['a']);
});

test('fitAxisTicks falls back to 300 px when the width is missing or 0', () => {
  assert.deepEqual(fitAxisTicks(HOURS, 0, 36), fitAxisTicks(HOURS, 300, 36));
  assert.deepEqual(fitAxisTicks(HOURS, undefined, 36), fitAxisTicks(HOURS, 300, 36));
  assert.deepEqual(fitAxisTicks(HOURS, null, 36), fitAxisTicks(HOURS, 300, 36));
});

test('fitAxisTicks is always an ordered subset, non-empty, and never touches', () => {
  const dayList = Array.from({ length: 14 }, (_, i) => `Day ${i + 1}`);
  const widths = [0, 40, 120, 330, 400, 800, 1280, 1600, 2046, 2558];
  for (const width of widths) {
    for (const [values, labelWidth] of [[HOURS, 36], [dayList, 52]]) {
      const kept = fitAxisTicks(values, width, labelWidth);
      assert.ok(kept.length >= 1, `empty at width ${width}`);
      const idx = kept.map((v) => values.indexOf(v));
      assert.equal(idx.every((i) => i >= 0), true, `not a subset at width ${width}`);
      assert.equal(idx.every((i, k) => k === 0 || i > idx[k - 1]), true, `out of order at width ${width}`);
      const plot = width > 0 ? width : 300;
      assert.equal(ticksClear(values, kept, plot, labelWidth), true, `touch at width ${width}`);
    }
  }
});

// The axis overhead and label widths (wave of 2027-01-01, walk ENG2). The
// measured DOM boxes at every viewport: an "HH:MM" tick label is 36.3125 px
// wide, a "Wed 9" tick label up to 43.5625 px.
const RENDERED_HOUR_LABEL_PX = 36.3125;
const RENDERED_DATE_LABEL_PX = 43.5625;

// The walks measured the SVG plot span behind the x ticks: 209.08 px for the
// 24 hour bands at 390 px. Every chart used a right margin of 8 px then; the
// new right margins (24 px intraday, 28 px for the date charts) take that much
// off the span again.
const PLOT_390_PX = 209.08;
const INTRADAY_RIGHT_MARGIN_GROWTH_PX = 16;

// Gap between two kept ticks on a category axis: one band per value and the
// tick centred in its band, so a band is plotWidthPx / count and two ticks
// indexDelta bands apart sit indexDelta bands apart.
function bandGapPx(plotWidthPx, count, indexDelta) {
  return indexDelta * (plotWidthPx / count);
}

test('plotWidthFor takes the axis overhead off the measured wrapper width', () => {
  assert.equal(plotWidthFor(264, INTRADAY_AXIS_OVERHEAD_PX), 178);
  assert.equal(plotWidthFor(402, INTRADAY_AXIS_OVERHEAD_PX), 316);
  assert.equal(plotWidthFor(390, DATE_AXIS_OVERHEAD_PX), 300);
  // A wrapper narrower than the overhead leaves no plot to fit to, never a
  // negative width.
  assert.equal(plotWidthFor(40, DATE_AXIS_OVERHEAD_PX), 0);
  assert.equal(plotWidthFor(0, INTRADAY_AXIS_OVERHEAD_PX), 0);
  assert.equal(plotWidthFor(undefined, DATE_AXIS_OVERHEAD_PX), 0);
});

test('the overhead and the right margins hold the y axis and half a label', () => {
  // Both label widths leave air over the rendered box.
  assert.ok(HOUR_TICK_LABEL_PX > RENDERED_HOUR_LABEL_PX);
  assert.ok(DATE_TICK_LABEL_PX > RENDERED_DATE_LABEL_PX);
  // The last tick sits in the middle of its band, so its right half runs
  // into the right margin: the margin must hold half a rendered label.
  assert.ok(INTRADAY_CHART_MARGIN.right >= RENDERED_HOUR_LABEL_PX / 2);
  assert.ok(DATE_CHART_MARGIN.right >= RENDERED_DATE_LABEL_PX / 2);
  for (const margin of [INTRADAY_CHART_MARGIN, DATE_CHART_MARGIN]) {
    assert.equal(margin.left, 0);
    assert.equal(margin.top, 12);
    assert.equal(margin.bottom, 0);
  }
  // The overhead holds the right margin and the y axis labels beside it.
  assert.ok(INTRADAY_AXIS_OVERHEAD_PX - INTRADAY_CHART_MARGIN.right >= 60);
  assert.ok(DATE_AXIS_OVERHEAD_PX - DATE_CHART_MARGIN.right >= 60);
});

test('the old 264 px fit collided at 390 px and the new plot width does not', () => {
  // The bug, reproduced: 36 px labels fitted to the raw 264 px wrapper kept
  // 6 hour labels 4 bands apart, but the real axis was narrower.
  const bugKept = fitAxisTicks(HOURS, 264, 36);
  assert.equal(bugKept.length, 6);
  const bugGap = bandGapPx(PLOT_390_PX, HOURS.length, 4);
  assert.equal(bugGap.toFixed(2), '34.85');
  assert.ok(bugGap < RENDERED_HOUR_LABEL_PX, `bug gap ${bugGap}`);
  // 34.847 - 36.3125 = -1.47 px, the overlap the walk measured.
  assert.equal((bugGap - RENDERED_HOUR_LABEL_PX).toFixed(2), '-1.47');

  // The fix: the overhead comes off before fitting, and the labels keep air.
  const plot = plotWidthFor(264, INTRADAY_AXIS_OVERHEAD_PX);
  assert.equal(plot, 178);
  const kept = fitAxisTicks(HOURS, plot, HOUR_TICK_LABEL_PX);
  assert.equal(kept.length, 4);
  assert.equal(ticksClear(HOURS, kept, plot, HOUR_TICK_LABEL_PX), true);
  const idx = kept.map((v) => HOURS.indexOf(v));
  assert.deepEqual(idx, [0, 6, 12, 18]);
  const realPlot = PLOT_390_PX - INTRADAY_RIGHT_MARGIN_GROWTH_PX;
  for (let i = 1; i < idx.length; i += 1) {
    const gap = bandGapPx(realPlot, HOURS.length, idx[i] - idx[i - 1]);
    assert.ok(gap >= HOUR_TICK_LABEL_PX, `gap ${gap} under ${HOUR_TICK_LABEL_PX}`);
    assert.ok(gap - RENDERED_HOUR_LABEL_PX >= 6, `air ${gap - RENDERED_HOUR_LABEL_PX}`);
  }
});

test('the 4 day date axis at 192 px keeps 2 labels that clear 52 px', () => {
  const days = ['Wed 9', 'Fri 18', 'Sun 20', 'Mon 21'];
  // 192 / 52 = 3 labels at most, so the fitter steps by 2: 2 of the 4 labels
  // are kept, index 0 and index 2.
  const kept = fitAxisTicks(days, 192, DATE_TICK_LABEL_PX);
  assert.deepEqual(kept, ['Wed 9', 'Sun 20']);
  assert.equal(ticksClear(days, kept, 192, DATE_TICK_LABEL_PX), true);
  // On the real 4 band axis at 192 px the two kept labels sit 96 px apart.
  const gap = bandGapPx(192, days.length, 2);
  assert.equal(gap, 96);
  assert.ok(gap >= DATE_TICK_LABEL_PX);
  assert.ok(gap - RENDERED_DATE_LABEL_PX >= 6);
});

test('the intraday axis never collides at the three measured widths', () => {
  // The wrapper width the walks measured and the plot span they measured
  // behind it, before the right margin grew from 8 to 24 px.
  const walks = [
    { viewport: 390, wrapper: 264, plot: 209.08 },
    { viewport: 1280, wrapper: 402, plot: 330.03 },
    { viewport: 1600, wrapper: 566, plot: 494 },
  ];
  for (const walk of walks) {
    const kept = fitAxisTicks(
      HOURS,
      plotWidthFor(walk.wrapper, INTRADAY_AXIS_OVERHEAD_PX),
      HOUR_TICK_LABEL_PX,
    );
    assert.ok(kept.length >= 3, `only ${kept.length} labels at ${walk.viewport}`);
    const plot = walk.plot - INTRADAY_RIGHT_MARGIN_GROWTH_PX;
    const idx = kept.map((v) => HOURS.indexOf(v));
    for (let i = 1; i < idx.length; i += 1) {
      const gap = bandGapPx(plot, HOURS.length, idx[i] - idx[i - 1]);
      assert.ok(gap >= HOUR_TICK_LABEL_PX, `gap ${gap} at ${walk.viewport}`);
      assert.ok(gap - RENDERED_HOUR_LABEL_PX >= 6, `air ${gap - RENDERED_HOUR_LABEL_PX} at ${walk.viewport}`);
    }
  }
});
