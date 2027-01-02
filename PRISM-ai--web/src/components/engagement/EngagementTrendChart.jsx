import { useMemo } from 'react';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import useEngagementTrend from '../../hooks/useEngagementTrend';
import EngagementChartCard from './EngagementChartCard';
import { SkeletonChart } from '../Skeleton';
import {
  fitAxisTicks,
  plotWidthFor,
  DATE_AXIS_OVERHEAD_PX,
  DATE_CHART_MARGIN,
  DATE_TICK_LABEL_PX,
} from './engagementChartRules';
import useChartWidth from './useChartWidth';
import './EngagementTrendChart.css';

// ISO date (YYYY-MM-DD) in local time, same helper as the Engagement page.
function isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Full date for tooltips, captions and the footer: "Tue, 29 December 2026".
function longDate(iso) {
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime())
    ? String(iso)
    : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
}

// Short axis label: "Tue 29".
function shortDay(iso) {
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime())
    ? String(iso)
    : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric' });
}

// The window of calendar days ending on endDate, oldest first. The route
// returns only days that have data, so the empty slots the line must break
// on are built here and joined to the rows afterwards.
function dayWindow(endDate, count) {
  const end = new Date(`${endDate}T00:00:00`);
  if (Number.isNaN(end.getTime())) return [];
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(end);
    d.setDate(d.getDate() - i);
    out.push(isoDate(d));
  }
  return out;
}

// First numeric value among alias keys; tolerates strings like "78%". The
// bridge is built in parallel, so rows are read permissively (snake and
// camel), the way useEngagement.js reads its rows.
function pickNum(row, keys) {
  for (const key of keys) {
    const raw = row ? row[key] : undefined;
    if (raw == null) continue;
    const n = Number(String(raw).replace('%', '').trim());
    if (!Number.isNaN(n)) return n;
  }
  return null;
}

function pctTick(v) {
  return `${v}%`;
}

// EngagementTrendChart (plan 7.3): the attentive share per day as one line
// over the window ending on the chosen date. The rules that prove it: the
// line breaks on days without data (a gap, never a zero); the vertical axis
// is fixed from 0 to 100; each point reads "72% of 6 students" on hover;
// fewer than two days with data shows "Not enough days recorded yet".
export default function EngagementTrendChart({ date, days = 14, year }) {
  const { data, loading, error, refresh } = useEngagementTrend({ date, days, year });
  const [chartRef, chartWidth] = useChartWidth();

  const points = useMemo(function buildPoints() {
    const rows = Array.isArray(data)
      ? data
      : ((data && Array.isArray(data.days)) ? data.days : []);
    const byDate = new Map();
    rows.forEach(function index(r) {
      if (r && r.date) byDate.set(String(r.date).slice(0, 10), r);
    });
    return dayWindow(date, days).map(function point(iso) {
      const row = byDate.get(iso);
      const students = pickNum(row, ['students']);
      const attentive = pickNum(row, ['attentive_pct', 'attentivePct']);
      // A day without data has no point and no zero, so the line breaks.
      const hasData = row != null && students != null && students > 0 && attentive != null;
      return { date: iso, day: shortDay(iso), students, attentive: hasData ? attentive : null };
    });
  }, [data, date, days]);

  const daysWithData = points.filter(function hasPoint(p) {
    return p.attentive != null;
  }).length;

  // Only the day labels that clear each other on the real x axis at this
  // width ('Wed 9' at 12 px plus air is 52 px). The measured wrapper width
  // includes the y axis and the margins, so the fitter gets the plot width
  // the labels actually share. interval={0} makes recharts draw this list
  // exactly.
  const visibleDayTicks = fitAxisTicks(
    points.map(function dayOf(p) { return p.day; }),
    plotWidthFor(chartWidth, DATE_AXIS_OVERHEAD_PX),
    DATE_TICK_LABEL_PX,
  );

  // Caption count: the students figure of the latest day with data, the count
  // the route returns. It always says "with data".
  const captionCount = useMemo(function countLatest() {
    const withData = points.filter(function hasPoint(p) { return p.attentive != null; });
    if (withData.length === 0) return null;
    return withData[withData.length - 1].students;
  }, [points]);

  const empty = !loading && !error && daysWithData < 2;

  return (
    <EngagementChartCard
      title={`Attentive share, last ${days} days`}
      subtitle={
        loading
          ? ''
          : (captionCount == null
            ? 'No students with data yet'
            : `of ${captionCount} ${captionCount === 1 ? 'student' : 'students'} with data`)
      }
      footer={`${days} days ending ${longDate(date)}`}
    >
      <div className="engagement-trend-chart" ref={chartRef}>
        {loading ? (
          <SkeletonChart />
        ) : error ? (
          <div className="engagement-trend-error">
            <p>Couldn&apos;t load the attention trend.</p>
            <button type="button" className="btn btn-outline" onClick={refresh}>
              Try again
            </button>
          </div>
        ) : empty ? (
          <div className="engagement-trend-empty">Not enough days recorded yet</div>
        ) : (
          <ResponsiveContainer width="100%" height={280}>
            <LineChart data={points} margin={DATE_CHART_MARGIN}>
              <CartesianGrid strokeDasharray="4 4" stroke="#1F1A12" strokeOpacity={0.18} />
              <XAxis dataKey="day" ticks={visibleDayTicks} interval={0} fontSize={12} stroke="#1F1A12" />
              <YAxis
                fontSize={12}
                stroke="#1F1A12"
                domain={[0, 100]}
                ticks={[0, 25, 50, 75, 100]}
                tickFormatter={pctTick}
              />
              <Tooltip
                cursor={{ stroke: 'rgba(31,26,18,0.3)', strokeDasharray: '4 4' }}
                formatter={function formatPoint(value, name, item) {
                  const row = (item && item.payload) || {};
                  const n = typeof row.students === 'number' ? row.students : null;
                  const base = n == null ? '' : ` of ${n} ${n === 1 ? 'student' : 'students'}`;
                  return [`${value}%${base}`, 'Attentive'];
                }}
                labelFormatter={function formatLabel(day) {
                  const p = points.find(function match(x) { return x.day === day; });
                  return longDate(p ? p.date : day);
                }}
              />
              {/* Top margin keeps the 100% dot inside the SVG, as on Reports. */}
              <Line
                type="monotone"
                dataKey="attentive"
                stroke="#2F75C9"
                strokeWidth={3}
                connectNulls={false}
                dot={{ fill: '#F2C744', stroke: '#1F1A12', strokeWidth: 2, r: 5 }}
                activeDot={{ r: 7, fill: '#2F75C9', stroke: '#1F1A12', strokeWidth: 2 }}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>
    </EngagementChartCard>
  );
}
