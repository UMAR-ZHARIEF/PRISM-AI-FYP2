import { useMemo } from 'react';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ScatterChart,
  Scatter,
  Legend,
} from 'recharts';
import useEngagementAttendance from '../../hooks/useEngagementAttendance';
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
import './EngagementAttendanceChart.css';

// Full date for tooltips: "Tue, 29 December 2026".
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

function pctOrDash(v) {
  return v == null ? '-' : `${v}%`;
}

// Hover card for one student dot: the name and both rates.
function DotTip({ active, payload }) {
  if (!active || !payload || !payload.length) return null;
  const row = payload[0].payload || {};
  return (
    <div className="engagement-attendance-tip">
      <strong>{row.name}</strong>
      <span>Attendance {pctOrDash(row.attendance)}</span>
      <span>Attentive {pctOrDash(row.attentive)}</span>
    </div>
  );
}

// EngagementAttendanceChart (plan 7.6): attendance set against attention for
// the window ending on the chosen date. Top: attendance rate and attentive
// share as two lines over the same days, both axes 0 to 100; a day without
// marks gets no point, never a zero. Bottom: one dot per student, attendance
// left to right and attentive share bottom to top, name on hover, four
// corner labels. The dot plot appears only with 5 or more students, else
// "Not enough students to compare". No correlation number, at any size.
// Feature E: classSectionId rides in the hook's options object so the page
// can narrow the whole card to one chosen class.
export default function EngagementAttendanceChart({ date, days = 14, year, classSectionId }) {
  const { data, loading, error, refresh } = useEngagementAttendance({ date, days, year, classSectionId });
  const [chartRef, chartWidth] = useChartWidth();

  // Day rows from the route: date, students, attendance_pct, attentive_pct.
  const dayRows = useMemo(function buildDayRows() {
    const body = (data && !Array.isArray(data)) ? data : {};
    const rows = Array.isArray(body.days) ? body.days : [];
    return rows
      .map(function read(r) {
        return {
          date: r && r.date ? String(r.date).slice(0, 10) : '',
          students: pickNum(r, ['students']),
          attendance: pickNum(r, ['attendance_pct', 'attendancePct']),
          attentive: pickNum(r, ['attentive_pct', 'attentivePct']),
        };
      })
      .filter(function keep(r) { return r.date; })
      .sort(function byDateAsc(a, b) {
        return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
      })
      .map(function label(r) {
        return { ...r, day: shortDay(r.date) };
      });
  }, [data]);

  // Student rows from the route: one per student with data in the window.
  const studentRows = useMemo(function buildStudentRows() {
    const body = (data && !Array.isArray(data)) ? data : {};
    const rows = Array.isArray(body.students) ? body.students : [];
    return rows.map(function read(r, i) {
      return {
        id: (r && (r.student_id ?? r.studentId)) ?? i,
        name: (r && (r.student_name ?? r.studentName ?? r.name)) || 'Unknown student',
        attendance: pickNum(r, ['attendance_pct', 'attendancePct']),
        attentive: pickNum(r, ['attentive_pct', 'attentivePct']),
      };
    });
  }, [data]);

  // A student without a placeable dot (a rate cannot be worked out) is left
  // out of the plot; a missing number is never drawn as zero.
  const dots = studentRows.filter(function placeable(d) {
    return d.attendance != null && d.attentive != null;
  });

  const empty = !loading && !error && dayRows.length === 0 && studentRows.length === 0;
  const showDots = !loading && !error && studentRows.length >= 5;

  // Only the day labels that clear each other on the real x axis at this
  // width ('Wed 9' at 12 px plus air is 52 px). The measured wrapper width
  // includes the y axis and the margins, so the fitter gets the plot width
  // the labels actually share. interval={0} makes recharts draw this list
  // exactly.
  const visibleDayTicks = fitAxisTicks(
    dayRows.map(function dayOf(r) { return r.day; }),
    plotWidthFor(chartWidth, DATE_AXIS_OVERHEAD_PX),
    DATE_TICK_LABEL_PX,
  );

  return (
    <EngagementChartCard
      title="Attendance against attention"
      subtitle={
        loading
          ? ''
          : (studentRows.length === 0
            ? 'No students with data yet'
            : `of ${studentRows.length} ${studentRows.length === 1 ? 'student' : 'students'} with data`)
      }
      footer="Students who were not marked count as absent."
    >
      <div className="engagement-attendance-chart" ref={chartRef}>
        {loading ? (
          <SkeletonChart />
        ) : error ? (
          <div className="engagement-attendance-error">
            <p>Couldn&apos;t load the attendance chart.</p>
            <button type="button" className="btn btn-outline" onClick={refresh}>
              Try again
            </button>
          </div>
        ) : empty ? (
          <div className="engagement-attendance-empty">No recorded days in this window yet</div>
        ) : (
          <>
            {dayRows.length === 0 ? (
              <div className="engagement-attendance-empty">No recorded days in this window yet</div>
            ) : (
              <ResponsiveContainer width="100%" height={320}>
                <LineChart data={dayRows} margin={DATE_CHART_MARGIN}>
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
                    formatter={function formatDayValue(value, name) {
                      return [`${value}%`, name];
                    }}
                    labelFormatter={function formatLabel(day) {
                      const r = dayRows.find(function match(x) { return x.day === day; });
                      return longDate(r ? r.date : day);
                    }}
                  />
                  <Legend />
                  {/* connectNulls stays false: a day without marks is a gap. */}
                  <Line
                    name="Attendance rate"
                    type="monotone"
                    dataKey="attendance"
                    stroke="#2F75C9"
                    strokeWidth={3}
                    connectNulls={false}
                    dot={{ fill: '#F2C744', stroke: '#1F1A12', strokeWidth: 2, r: 5 }}
                    activeDot={{ r: 7, fill: '#2F75C9', stroke: '#1F1A12', strokeWidth: 2 }}
                    isAnimationActive={false}
                  />
                  <Line
                    name="Attentive share"
                    type="monotone"
                    dataKey="attentive"
                    stroke="#4FA764"
                    strokeWidth={3}
                    connectNulls={false}
                    dot={{ fill: '#F2C744', stroke: '#1F1A12', strokeWidth: 2, r: 5 }}
                    activeDot={{ r: 7, fill: '#4FA764', stroke: '#1F1A12', strokeWidth: 2 }}
                    isAnimationActive={false}
                  />
                </LineChart>
              </ResponsiveContainer>
            )}
            <div className="engagement-attendance-dots">
              <p className="engagement-attendance-dots-caption">
                Left to right: attendance rate over the window. Bottom to top: attentive share on the days with data.
              </p>
              {showDots ? (
                <div className="engagement-attendance-scatter">
                  <span className="engagement-attendance-corner tl">Away but switched on</span>
                  <span className="engagement-attendance-corner tr">Present and switched on</span>
                  <span className="engagement-attendance-corner bl">Away and switched off</span>
                  <span className="engagement-attendance-corner br">Present but switched off</span>
                  <ResponsiveContainer width="100%" height={320}>
                    <ScatterChart margin={{ top: 12, right: 16, bottom: 4, left: 0 }}>
                      <CartesianGrid strokeDasharray="4 4" stroke="#1F1A12" strokeOpacity={0.18} />
                      <XAxis
                        type="number"
                        dataKey="attendance"
                        domain={[0, 100]}
                        fontSize={12}
                        stroke="#1F1A12"
                        ticks={[0, 25, 50, 75, 100]}
                        tickFormatter={pctTick}
                      />
                      <YAxis
                        type="number"
                        dataKey="attentive"
                        domain={[0, 100]}
                        fontSize={12}
                        stroke="#1F1A12"
                        ticks={[0, 25, 50, 75, 100]}
                        tickFormatter={pctTick}
                      />
                      <Tooltip cursor={{ strokeDasharray: '4 4' }} content={<DotTip />} />
                      <Scatter data={dots} fill="#2F75C9" isAnimationActive={false} />
                    </ScatterChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <div className="engagement-attendance-empty">Not enough students to compare</div>
              )}
            </div>
          </>
        )}
      </div>
    </EngagementChartCard>
  );
}
