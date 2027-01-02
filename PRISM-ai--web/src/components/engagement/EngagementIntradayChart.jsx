import { useMemo } from 'react';
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import useEngagementIntraday from '../../hooks/useEngagementIntraday';
import EngagementChartCard from './EngagementChartCard';
import { SkeletonChart } from '../Skeleton';
import {
  fillGaps,
  fitAxisTicks,
  plotWidthFor,
  INTRADAY_AXIS_OVERHEAD_PX,
  INTRADAY_CHART_MARGIN,
  HOUR_TICK_LABEL_PX,
  STATE_COLORS,
  NO_FACE_KEY,
} from './engagementChartRules';
import useChartWidth from './useChartWidth';
import './EngagementIntradayChart.css';

// Full date for the caption and the footer: "Tue, 29 December 2026".
function longDate(iso) {
  const d = new Date(`${String(iso)}T00:00:00`);
  return Number.isNaN(d.getTime())
    ? String(iso)
    : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
}

function pctTick(v) {
  return `${v}%`;
}

// First numeric-ish value among alias keys; tolerates strings like "78%".
// The bridge is built in parallel, so buckets are read permissively (snake
// and camel), the way the other attention charts read their rows.
function pickNum(row, keys) {
  for (const key of keys) {
    const raw = row ? row[key] : undefined;
    if (raw == null) continue;
    const n = Number(String(raw).replace('%', '').trim());
    if (!Number.isNaN(n)) return n;
  }
  return null;
}

// One plain share for the tooltip: rounded for reading, null shown as a dash.
function fmtShare(v) {
  if (v == null) return '-';
  return `${Math.round(v)}%`;
}

// The tooltip body (plan 7.4): the step's time, the three shares and the
// number of readings. A gap step says so plainly and never shows a zero.
function IntradayTooltip({ active, payload }) {
  if (!active || !payload || payload.length === 0) return null;
  const row = (payload[0] && payload[0].payload) || {};
  const shares = [
    { name: 'Attentive', value: row.attentive_pct, color: STATE_COLORS.attentive },
    { name: 'Disengaged', value: row.disengaged_pct, color: STATE_COLORS.disengaged },
    { name: 'No face', value: row.no_face_pct, color: STATE_COLORS[NO_FACE_KEY] },
  ];
  const gapStep = row.gap || row.readings == null;
  return (
    <div className="engagement-intraday-tip">
      <p className="engagement-intraday-tip-time">
        {row.start}
        {row.end ? ` to ${row.end}` : ''}
      </p>
      {gapStep ? (
        <p className="engagement-intraday-tip-line">No readings in this step</p>
      ) : (
        shares.map(function line(s) {
          return (
            <p key={s.name} className="engagement-intraday-tip-line">
              <span className="engagement-intraday-tip-dot" style={{ background: s.color }} />
              {s.name}: {fmtShare(s.value)}
            </p>
          );
        })
      )}
      {!gapStep ? (
        <p className="engagement-intraday-tip-line">
          {row.readings} {row.readings === 1 ? 'reading' : 'readings'}
        </p>
      ) : null}
    </div>
  );
}

// EngagementIntradayChart (plan 7.4): the day timeline in steps of 5 minutes.
// Every step shows three parts, attentive, disengaged and no face. Steps
// without readings between the first and last reading are blank gaps, never
// zeros, and nothing is drawn before the first or after the last reading
// (the gap grid comes from fillGaps in engagementChartRules.js).
export default function EngagementIntradayChart({ date, year, minutes = 5 }) {
  const { data, loading, error, refresh } = useEngagementIntraday({ date, minutes, year });
  const [chartRef, chartWidth] = useChartWidth();

  const grid = useMemo(function buildGrid() {
    const body = data && !Array.isArray(data) ? data : {};
    const buckets = Array.isArray(body.buckets) ? body.buckets : (Array.isArray(data) ? data : []);
    // Numeric shares only: recharts stacks numbers, so a string share is
    // coerced here and a missing one stays null, never a made-up zero.
    const steps = buckets.map(function row(r) {
      return {
        start: r && r.start != null ? String(r.start) : null,
        end: r && r.end != null ? String(r.end) : null,
        students: pickNum(r, ['students']),
        readings: pickNum(r, ['readings']),
        attentive_pct: pickNum(r, ['attentive_pct', 'attentivePct']),
        disengaged_pct: pickNum(r, ['disengaged_pct', 'disengagedPct']),
        no_face_pct: pickNum(r, ['no_face_pct', 'noFacePct']),
      };
    }).filter(function hasStart(r) { return r.start != null; });
    return fillGaps(steps, { minutes });
  }, [data, minutes]);

  // Caption count: students with data that day. The route returns the per
  // student reading list; the widest step is the fallback.
  const studentsCount = useMemo(function countStudents() {
    const body = data && !Array.isArray(data) ? data : {};
    if (Array.isArray(body.students)) return body.students.length;
    const tops = grid
      .filter(function withData(r) { return !r.gap && r.students != null; })
      .map(function num(r) { return Number(r.students); })
      .filter(Number.isFinite);
    return tops.length ? Math.max(...tops) : null;
  }, [data, grid]);

  // X ticks sit on the hour marks only, so a crowded day stays readable.
  const hourTicks = grid.filter(function onHour(r) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(r.start);
    return Boolean(m) && Number(m[2]) === 0;
  }).map(function label(r) { return r.start; });

  // Only the hour labels that clear each other on the real x axis at this
  // width ('HH:00' at 12 px plus air is 42 px). The measured wrapper width
  // includes the y axis and the margins, so the fitter gets the plot width
  // the labels actually share. interval={0} makes recharts draw this list
  // exactly.
  const visibleHourTicks = fitAxisTicks(
    hourTicks,
    plotWidthFor(chartWidth, INTRADAY_AXIS_OVERHEAD_PX),
    HOUR_TICK_LABEL_PX,
  );

  const empty = !loading && !error && grid.length === 0;
  const subtitle = loading
    ? ''
    : (studentsCount == null
      ? 'No students with data yet'
      : `of ${studentsCount} ${studentsCount === 1 ? 'student' : 'students'} with data`);

  return (
    <EngagementChartCard
      title="Attention through the day"
      subtitle={subtitle}
      footer={`${minutes}-minute steps on ${longDate(date)}. Blank means the camera saw nobody. The first 60 seconds of an absence are not recorded.`}
    >
      <div className="engagement-intraday-chart" ref={chartRef}>
        {loading ? (
          <SkeletonChart />
        ) : error ? (
          <div className="engagement-intraday-error">
            <p>Couldn&apos;t load the day timeline.</p>
            <button type="button" className="btn btn-outline" onClick={refresh}>
              Try again
            </button>
          </div>
        ) : empty ? (
          <div className="engagement-intraday-empty">No readings were recorded on this day yet.</div>
        ) : (
          <>
            <ResponsiveContainer width="100%" height={260}>
              <BarChart data={grid} margin={INTRADAY_CHART_MARGIN}>
                <CartesianGrid strokeDasharray="4 4" stroke="#1F1A12" strokeOpacity={0.18} />
                <XAxis
                  dataKey="start"
                  ticks={visibleHourTicks}
                  interval={0}
                  fontSize={12}
                  stroke="#1F1A12"
                />
                <YAxis
                  fontSize={12}
                  stroke="#1F1A12"
                  domain={[0, 100]}
                  ticks={[0, 25, 50, 75, 100]}
                  tickFormatter={pctTick}
                />
                <Tooltip
                  cursor={{ fill: 'rgba(31,26,18,0.06)' }}
                  content={<IntradayTooltip />}
                />
                {/* A gap step carries null shares, so recharts draws nothing
                    there: gaps stay blank, never zeros. */}
                <Bar dataKey="attentive_pct" name="Attentive" stackId="state" fill={STATE_COLORS.attentive} isAnimationActive={false} />
                <Bar dataKey="disengaged_pct" name="Disengaged" stackId="state" fill={STATE_COLORS.disengaged} isAnimationActive={false} />
                <Bar dataKey="no_face_pct" name="No face" stackId="state" fill={STATE_COLORS[NO_FACE_KEY]} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
            <div className="engagement-intraday-legend">
              <span className="engagement-intraday-legend-item">
                <span className="engagement-intraday-dot" style={{ background: STATE_COLORS.attentive }} />
                Attentive
              </span>
              <span className="engagement-intraday-legend-item">
                <span className="engagement-intraday-dot" style={{ background: STATE_COLORS.disengaged }} />
                Disengaged
              </span>
              <span className="engagement-intraday-legend-item">
                <span className="engagement-intraday-dot" style={{ background: STATE_COLORS[NO_FACE_KEY] }} />
                No face
              </span>
            </div>
          </>
        )}
      </div>
    </EngagementChartCard>
  );
}
