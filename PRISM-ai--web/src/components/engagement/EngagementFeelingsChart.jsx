import { useMemo } from 'react';
import {
  PieChart,
  Pie,
  Cell,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import useEngagementFeelings from '../../hooks/useEngagementFeelings';
import EngagementChartCard from './EngagementChartCard';
import { SkeletonChart } from '../Skeleton';
import { feelBuckets, NO_FACE_KEY } from './engagementChartRules';
import './EngagementFeelingsChart.css';

// The four labels the current model spells, shown first in the legend
// (user decision 1): old-label readings keep their own slices in lowercase
// names beside them, and the chart never hides a feeling.
const NEW_LABELS = ['focused', 'happy', 'upset', 'worried'];

// Full date for the caption: "Tue, 29 December 2026".
function longDate(iso) {
  const d = new Date(`${String(iso)}T00:00:00`);
  return Number.isNaN(d.getTime())
    ? String(iso)
    : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
}

// Share of all readings the day holds, shown in the legend and the tooltip.
// A slice so small it rounds to nothing reads as "under 1%" instead of 0%.
function shareText(readings, total) {
  if (!total || readings == null) return '-';
  const pct = (readings / total) * 100;
  return pct >= 0.5 ? `${Math.round(pct)}%` : '<1%';
}

// The tooltip body: counts first, the share beside them (plan 7.2).
function FeelingsTooltip({ active, payload }) {
  if (!active || !payload || payload.length === 0) return null;
  const slice = (payload[0] && payload[0].payload) || {};
  return (
    <div className="engagement-feelings-tip">
      <p className="engagement-feelings-tip-line">
        <span className="engagement-feelings-tip-dot" style={{ background: slice.color }} />
        {slice.label}
      </p>
      <p className="engagement-feelings-tip-line">
        {slice.readings} {slice.readings === 1 ? 'reading' : 'readings'}
        {slice.share != null ? ` (${slice.share})` : ''}
      </p>
    </div>
  );
}

// EngagementFeelingsChart (plan 7.2 as rewritten by the refresh report):
// one slice per feeling, up to twelve, plus the grey no-face slice. Counting
// and colouring run only through engagementChartRules.js: the route's counts
// are unfolded into plain reading rows and feelBuckets applies the merge
// rule (Happy and happy are one slice), the attentive and disengaged groups
// and the fixed slice colours. No "other" group exists.
export default function EngagementFeelingsChart({ date, year }) {
  const { data, loading, error, refresh } = useEngagementFeelings({ date, year });

  const buckets = useMemo(function countFeelings() {
    // Raw per-reading rows (if the hook passes rows through) go straight in.
    if (Array.isArray(data)) return feelBuckets(data);
    const body = data || {};
    const emotions = Array.isArray(body.emotions) ? body.emotions : [];
    const noFaceCount = Number(body.no_face_readings != null ? body.no_face_readings : body.noFaceReadings) || 0;
    const rows = [];
    emotions.forEach(function each(entry) {
      if (!entry) return;
      const label = entry.feeling != null ? entry.feeling : (entry.emotion != null ? entry.emotion : entry.label);
      const n = Number(entry.readings != null ? entry.readings : entry.count);
      if (!label || !Number.isFinite(n) || n <= 0) return;
      for (let i = 0; i < Math.round(n); i += 1) rows.push({ emotion: String(label) });
    });
    for (let i = 0; i < noFaceCount; i += 1) rows.push({ engagement_state: NO_FACE_KEY });
    return feelBuckets(rows);
  }, [data]);

  // Display order only: the four new labels first, then the old labels in
  // the rules order, then the grey no-face slice last. Counts, groups and
  // colours are untouched; they come from feelBuckets.
  const slices = useMemo(function orderSlices() {
    const total = buckets.reduce(function sum(s, b) { return s + b.readings; }, 0);
    const feelings = buckets.filter(function isFeeling(b) { return b.group !== NO_FACE_KEY; });
    const noFace = buckets.filter(function isNoFace(b) { return b.group === NO_FACE_KEY; });
    const first = NEW_LABELS
      .map(function findNew(name) { return feelings.find(function same(b) { return b.key === name; }); })
      .filter(Boolean);
    const rest = feelings.filter(function older(b) { return !NEW_LABELS.includes(b.key); });
    return [...first, ...rest, ...noFace].map(function withShare(b) {
      return { ...b, share: shareText(b.readings, total) };
    });
  }, [buckets]);

  const totalReadings = buckets.reduce(function sum(s, b) { return s + b.readings; }, 0);

  // The dominant feeling, named in plain words in the footer. A day of only
  // no-face readings has no dominant feeling.
  const dominant = useMemo(function findDominant() {
    let best = null;
    buckets.forEach(function bigger(b) {
      if (b.group === NO_FACE_KEY) return;
      if (!best || b.readings > best.readings) best = b;
    });
    return best;
  }, [buckets]);

  const studentsCount = useMemo(function countStudents() {
    const body = data && !Array.isArray(data) ? data : {};
    // The hook reads students permissively: the route's count as a number,
    // or a per-student list from an older shape.
    if (Array.isArray(body.students)) return body.students.length;
    if (body.students == null) return null;
    const n = Number(String(body.students).replace('%', '').trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }, [data]);

  const empty = !loading && !error && totalReadings === 0;
  const subtitle = loading
    ? ''
    : (studentsCount == null
      ? 'No students with data yet'
      : `of ${studentsCount} ${studentsCount === 1 ? 'student' : 'students'} with data`);

  const footer = [
    dominant ? `Most seen feeling: ${dominant.label}, ${dominant.readings} of ${totalReadings} readings.` : '',
    `Labels are the model's estimate of the feeling on a face. Neutral counts as attentive. ${longDate(date)}`,
  ].filter(Boolean).join(' ');

  return (
    <EngagementChartCard
      title="Feelings recorded"
      subtitle={subtitle}
      footer={footer}
    >
      <div className="engagement-feelings-chart">
        {loading ? (
          <SkeletonChart />
        ) : error ? (
          <div className="engagement-feelings-error">
            <p>Couldn&apos;t load the feelings chart.</p>
            <button type="button" className="btn btn-outline" onClick={refresh}>
              Try again
            </button>
          </div>
        ) : empty ? (
          <div className="engagement-feelings-empty">No readings were recorded on this day yet.</div>
        ) : (
          <div className="engagement-feelings-body">
            <div className="engagement-feelings-donut">
              <ResponsiveContainer width="100%" height={230}>
                <PieChart>
                  <Pie
                    data={slices}
                    dataKey="readings"
                    nameKey="label"
                    cx="50%"
                    cy="50%"
                    innerRadius={58}
                    outerRadius={92}
                    paddingAngle={1.5}
                    stroke="#1F1A12"
                    strokeWidth={2}
                    isAnimationActive={false}
                  >
                    {slices.map(function sliceColor(s) {
                      return <Cell key={s.key} fill={s.color} />;
                    })}
                  </Pie>
                  <Tooltip content={<FeelingsTooltip />} />
                </PieChart>
              </ResponsiveContainer>
            </div>
            {/* The legend lists every slice, no face included. */}
            <ul className="engagement-feelings-legend">
              <li className="engagement-feelings-legend-head" aria-hidden="true">
                <span />
                <span>Feeling</span>
                <span>Readings</span>
                <span>Share</span>
              </li>
              {slices.map(function legendRow(s) {
                return (
                  <li key={s.key} className="engagement-feelings-legend-item">
                    <span className="engagement-feelings-swatch" style={{ background: s.color }} />
                    <span className="engagement-feelings-name">{s.label}</span>
                    <span className="engagement-feelings-count mono">{s.readings}</span>
                    <span className="engagement-feelings-share">{s.share}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </EngagementChartCard>
  );
}
