import { useMemo } from 'react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Cell, LabelList,
} from 'recharts';
import useEngagementClassComparison from '../../hooks/useEngagementClassComparison';
import EngagementChartCard from './EngagementChartCard';
import { classLabel, isSmallGroup, shareColor } from './engagementChartRules';
import { SkeletonChart } from '../Skeleton';
import './EngagementClassComparison.css';

// ISO date (YYYY-MM-DD) to "Tue, 29 December 2026", the date format the
// pages show. Same helper as the pages carry locally; kept here so the
// component is self-contained.
function longDate(iso) {
  if (!iso) return 'Today';
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
}

// First numeric-ish value among alias keys. Same permissive read as
// useEngagement.js: the bridge is built in parallel, so keys arrive in
// snake_case or camelCase and numbers may arrive as strings.
function pickNum(row, keys) {
  for (const key of keys) {
    const raw = row ? row[key] : undefined;
    if (raw == null) continue;
    const n = Number(String(raw).trim());
    if (!Number.isNaN(n)) return n;
  }
  return null;
}

function pickStr(row, keys) {
  for (const key of keys) {
    const raw = row ? row[key] : undefined;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return null;
}

// One class per row: year, name, students with data, attentive share.
function normalizeClassRow(row) {
  return {
    id: (row && (row.class_section_id ?? row.classSectionId ?? row.id)) ?? null,
    yearNum: pickNum(row, ['year_num', 'yearNum', 'year']),
    name: pickStr(row, ['name', 'class_name', 'className', 'class_section']),
    studentCount: pickNum(row, ['students', 'student_count', 'studentCount']),
    attentivePct: pickNum(row, ['attentive_pct', 'attentivePct']),
  };
}

// The three-part share bar and the band hexes come from
// engagementChartRules.js (STATE_COLORS / shareColor); the axis ink values
// below are the page token values for the SVG attributes.
const INK = '#1F1A12';
const INK_FAINT = '#756A4F';

// Students-with-data caption for one bar.
function studentCaption(count) {
  if (typeof count !== 'number') return '';
  return `of ${count} student${count !== 1 ? 's' : ''}`;
}

// Tooltip body in plain words: the share, its base, and the small-group
// flag for classes under 10 students with data. A module-scope component:
// creating components during render is against the rules of hooks lint.
function CompareTooltip({ active, payload }) {
  if (!active || !payload || payload.length === 0) return null;
  const row = payload[0].payload;
  if (!row) return null;
  return (
    <div className="eng-compare-tooltip">
      <p className="eng-compare-tooltip-title">{row.label}</p>
      {typeof row.attentivePct === 'number' ? (
        <>
          <p className="eng-compare-tooltip-line">
            Attentive share: <strong className="mono">{row.attentivePct}%</strong>
          </p>
          <p className="eng-compare-tooltip-line">{studentCaption(row.studentCount)}</p>
        </>
      ) : (
        <p className="eng-compare-tooltip-line">No data for this day.</p>
      )}
      {row.small && (
        <p className="eng-compare-tooltip-note">Small group: percentages mean little.</p>
      )}
    </div>
  );
}

// EngagementClassComparison: the class comparison card of the attention
// charts redesign (plan section 7.5). One horizontal bar per class, longest
// first, labelled year first ("Year 3 Bestari"), each bar carrying "of N
// students". Bars run 0 to 100 and colour by the share bands. A class with
// no readings that day keeps its row with the words "no data", never a zero
// bar. Fewer than two classes with data replaces the chart with the honest
// sentence. A class under 10 students with data is a small group and the
// card footer explains what that means.
//
// Data: the useEngagementClassComparison hook (route /api/engagement/classes).
//
// Props:
//   date   {string}  YYYY-MM-DD the chart shows.
//   year   {number|null} optional year filter handed to the hook.
//   window {string}  "day" (default) or "14d", handed to the hook.
export default function EngagementClassComparison({ date, year, window: windowKind = 'day' }) {
  const res = useEngagementClassComparison({ date, window: windowKind, year });

  // The hook returns { data: { classes: [...] }, loading, error, empty,
  // refresh }; accept a plain array or the concern-named key too, in case
  // the hook's shape moves. The choice sits in its own useMemo so the list
  // identity stays stable between renders.
  const rawList = useMemo(function resolveList() {
    const payload = res.data;
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.classes)) return payload.classes;
    if (Array.isArray(res.classes)) return res.classes;
    return [];
  }, [res.data, res.classes]);

  const chartData = useMemo(function buildChartData() {
    const normalized = rawList.map(normalizeClassRow);
    const withData = normalized
      .filter(function hasShare(r) { return typeof r.attentivePct === 'number'; })
      .sort(function longestFirst(a, b) { return b.attentivePct - a.attentivePct; });
    const noData = normalized
      .filter(function withoutShare(r) { return typeof r.attentivePct !== 'number'; })
      .sort(function byLabel(a, b) { return String(a.name).localeCompare(String(b.name)); });
    return [...withData, ...noData].map(function decorate(r) {
      return {
        ...r,
        label: classLabel(r.yearNum, r.name),
        small: isSmallGroup(r.studentCount),
      };
    });
  }, [rawList]);

  const withDataCount = chartData.filter(function hasShare(r) {
    return typeof r.attentivePct === 'number';
  }).length;
  const anySmall = chartData.some(function isSmall(r) { return r.small; });
  const showChart = withDataCount >= 2;

  // Plan section 7.5: fewer than two classes with data gets the sentence.
  const tooFewMessage = withDataCount === 0
    ? 'No class has data for this day.'
    : 'Only one class has data for this day.';
  const oneSmallClass = withDataCount === 1 && chartData.some(function smallSingle(r) {
    return r.small && typeof r.attentivePct === 'number';
  });

  // Caption at the end of each bar: "of N students" for classes with data,
  // "no data" for the rest, so a class with no readings is never a zero bar.
  // A plain function (not a component) handed to LabelList as content.
  function barLabel(props) {
    const { x = 0, y = 0, width = 0, height = 0, index = 0 } = props;
    const row = chartData[index];
    if (!row) return null;
    if (typeof row.attentivePct !== 'number') {
      return (
        <text x={x + 6} y={y + height / 2} fill={INK_FAINT} fontSize={12} dominantBaseline="middle">
          no data
        </text>
      );
    }
    return (
      <text x={x + width + 8} y={y + height / 2} fill={INK} fontSize={12} dominantBaseline="middle">
        {studentCaption(row.studentCount)}
      </text>
    );
  }

  // 280 is the plan's height for the paired charts; one row per class grows
  // the chart when a school-wide view holds many classes.
  const chartHeight = Math.max(280, chartData.length * 30 + 40);

  const subtitle = windowKind === '14d'
    ? `Attentive share by class, 14 days to ${longDate(date)}`
    : `Attentive share by class, ${longDate(date)}`;

  return (
    <EngagementChartCard
      title="Class comparison"
      subtitle={subtitle}
      footer={showChart && anySmall
        ? 'A small group has fewer than 10 students: percentages mean little.'
        : undefined}
    >
      {res.loading ? (
        <SkeletonChart />
      ) : res.error ? (
        <div className="eng-compare-state">
          <p>Couldn&apos;t load the class comparison.</p>
          <button type="button" className="btn btn-outline" onClick={res.refresh}>
            Try again
          </button>
        </div>
      ) : !showChart ? (
        <div className="eng-compare-state">
          <p>{tooFewMessage}</p>
          {oneSmallClass && (
            <p className="eng-compare-note">It is a small group: percentages mean little.</p>
          )}
        </div>
      ) : (
        <div className="eng-compare-chart">
          <ResponsiveContainer width="100%" height={chartHeight}>
            <BarChart data={chartData} layout="vertical" margin={{ top: 4, right: 130, bottom: 0, left: 8 }}>
              <CartesianGrid strokeDasharray="4 4" stroke={INK} strokeOpacity={0.18} horizontal={false} />
              <XAxis type="number" domain={[0, 100]} fontSize={12} stroke={INK} allowDecimals={false} />
              <YAxis type="category" dataKey="label" fontSize={12} width={110} stroke={INK} />
              <Tooltip cursor={{ fill: 'rgba(31, 26, 18, 0.06)' }} content={<CompareTooltip />} />
              <Bar dataKey="attentivePct" isAnimationActive={false}>
                {chartData.map(function toneCell(entry, i) {
                  return <Cell key={entry.id ?? i} fill={shareColor(entry.attentivePct) || 'transparent'} />;
                })}
                <LabelList dataKey="attentivePct" position="right" content={barLabel} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </EngagementChartCard>
  );
}
