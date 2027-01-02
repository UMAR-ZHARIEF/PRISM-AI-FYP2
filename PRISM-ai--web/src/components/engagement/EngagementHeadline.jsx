import { useMemo } from 'react';
import useEngagement, { computeEngagementStats } from '../../hooks/useEngagement';
import EngagementChartCard from './EngagementChartCard';
import { toneForPct, isSmallGroup, STATE_COLORS, NO_FACE_COLOR } from './engagementChartRules';
import { SkeletonChart } from '../Skeleton';
import './EngagementHeadline.css';

// ISO date (YYYY-MM-DD) to "Tue, 29 December 2026", the date format the
// pages show. Same helper as the pages carry locally; kept here so the
// component is self-contained.
function longDate(iso) {
  if (!iso) return 'Today';
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
}

// Mean of one per-student share over the rows that carry it, rounded to a
// whole percent. The base set is decided once (students with a summary that
// day, the rows where attentivePct is a number) so all three parts of the
// bar are averaged over exactly the same students, matching the headline
// number the server computes (plan section 9).
function meanShare(rows, field) {
  const values = rows.map(function pick(r) { return r[field]; })
    .filter(function numeric(v) { return typeof v === 'number'; });
  if (values.length === 0) return null;
  return Math.round(values.reduce(function sum(a, b) { return a + b; }, 0) / values.length);
}

// EngagementHeadline: the full-width headline card of the attention charts
// redesign (plan section 7.1). One large attentive share with its base ("of
// N students with data"), a three-part bar (attentive green, disengaged
// red, no face paper grey), the at-risk count, and the small-group care
// note when fewer than 10 students have data.
//
// Data: the existing useEngagement hook (per-student summaries for one
// date). The at-risk count can be passed in by the page (the Risk Overview
// High band count, the project's one at-risk rule); without the prop the
// same-day at_risk flag on the summary rows is the fallback.
//
// Props:
//   date        {string} YYYY-MM-DD the card shows (empty shows today).
//   year        {'all'|number} the page's chosen year. When it is a year,
//               only the summary rows of that year count (the summary route
//               returns year_num on every row; the hook keeps it as `year`);
//               'all', the default, shows every row the caller may see.
//   atRiskCount {number|null} optional at-risk count from the page's risk
//               hook; undefined falls back to the summary rows' atRisk flag.
//   readings    {number|null} optional readings count (R) for the base line,
//               from the page's feelings hook (the emotions route's
//               total_readings). Null shows the students count alone.
//   baseStudents {number|null} optional students count (N) for the base
//               line, from the page's feelings hook; missing falls back to
//               this card's own summary rows.
//   hasBase     {boolean} optional gate for the base line; the line shows
//               only when true (plan 7.1: "Based on R readings from N
//               students.").
export default function EngagementHeadline({ date, year = 'all', atRiskCount, readings, baseStudents, hasBase }) {
  const { summaries, loading, error, refresh } = useEngagement(date);

  // The page's year picker narrows this card the same way it narrows the
  // other views. The route takes no year parameter and returns year_num on
  // every row, so a chosen year keeps only that year's rows here; 'all' (or
  // anything that is not a year) keeps every row the caller may see.
  const chosenYear = Number(year);
  const scopedSummaries = useMemo(function filterYear() {
    if (!Number.isFinite(chosenYear)) return summaries;
    return summaries.filter(function inYear(r) { return r.year === chosenYear; });
  }, [summaries, chosenYear]);

  const stats = computeEngagementStats(scopedSummaries);

  // The three bar parts, averaged over the same base set the big number uses.
  const parts = useMemo(function computeParts() {
    const rowsWithData = scopedSummaries.filter(function hasData(r) {
      return typeof r.attentivePct === 'number';
    });
    return {
      attentive: meanShare(rowsWithData, 'attentivePct'),
      disengaged: meanShare(rowsWithData, 'disengagedPct'),
      noFace: meanShare(rowsWithData, 'offCameraPct'),
    };
  }, [scopedSummaries]);

  // The shared three-band colour rule from engagementChartRules.js:
  // 'green' | 'yellow' | 'red' | null.
  const tone = toneForPct(stats.attentiveAvg);
  // Plan 7.1: below 10 students the caption says small group, read with
  // care. The shared flag (engagementChartRules.isSmallGroup) carries the
  // same under-10 rule; an empty day never reaches it (no-data state first).
  const smallGroup = stats.studentCount > 0 && isSmallGroup(stats.studentCount);
  // Explicit prop wins (the page's High-band count); undefined uses the
  // summary rows' same-day flag; null renders as unknown.
  const atRisk = atRiskCount === undefined ? stats.atRiskCount : atRiskCount;
  const hasData = stats.studentCount > 0;
  // The base line's N: the page's feelings-route count when it hands one,
  // else this card's own (year-scoped) summary rows, the same route.
  const baseCount = typeof baseStudents === 'number' ? baseStudents : stats.studentCount;

  return (
    <EngagementChartCard
      title="Attentive share"
      subtitle={longDate(date)}
    >
      {loading ? (
        <SkeletonChart />
      ) : error ? (
        <div className="eng-headline-state">
          <p>Couldn&apos;t load the engagement summary.</p>
          <button type="button" className="btn btn-outline" onClick={refresh}>
            Try again
          </button>
        </div>
      ) : !hasData ? (
        <div className="eng-headline-state">
          <p>No engagement data recorded for {longDate(date)}.</p>
        </div>
      ) : (
        <>
          <div className="eng-headline-top">
            <span className={`eng-headline-number mono${tone ? ` tone-${tone}` : ''}`}>
              {stats.attentiveAvg == null ? '-' : `${stats.attentiveAvg}%`}
            </span>
            <span className="eng-headline-caption">
              attentive share, of {stats.studentCount} student{stats.studentCount !== 1 ? 's' : ''} with data
            </span>
          </div>
          {smallGroup && (
            <p className="eng-headline-note">Small group, read with care.</p>
          )}

          {/* One bar, three parts: attentive, disengaged, no face. Widths are
              the plain group averages; parts that cannot be worked out are
              left out, never drawn as zero. The unaccounted remainder stays
              as the track colour. */}
          <div
            className="eng-headline-bar"
            role="img"
            aria-label={`Attentive ${parts.attentive ?? 'unknown'} percent, disengaged ${parts.disengaged ?? 'unknown'} percent, no face ${parts.noFace ?? 'unknown'} percent, of ${stats.studentCount} students`}
          >
            {typeof parts.attentive === 'number' && (
              <div className="eng-headline-bar-part attentive" style={{ width: `${parts.attentive}%`, background: STATE_COLORS.attentive }} />
            )}
            {typeof parts.disengaged === 'number' && (
              <div className="eng-headline-bar-part disengaged" style={{ width: `${parts.disengaged}%`, background: STATE_COLORS.disengaged }} />
            )}
            {typeof parts.noFace === 'number' && (
              <div className="eng-headline-bar-part no-face" style={{ width: `${parts.noFace}%`, background: NO_FACE_COLOR }} />
            )}
          </div>
          <div className="eng-headline-scale mono" aria-hidden="true">
            <span>0%</span><span>100%</span>
          </div>

          <div className="eng-headline-bottom">
            <div className="eng-headline-legend">
              <span className="eng-headline-legend-item">
                <span className="eng-headline-swatch" style={{ background: STATE_COLORS.attentive }} />
                Attentive {typeof parts.attentive === 'number' ? `${parts.attentive}%` : '-'}
              </span>
              <span className="eng-headline-legend-item">
                <span className="eng-headline-swatch" style={{ background: STATE_COLORS.disengaged }} />
                Disengaged {typeof parts.disengaged === 'number' ? `${parts.disengaged}%` : '-'}
              </span>
              <span className="eng-headline-legend-item">
                <span className="eng-headline-swatch" style={{ background: NO_FACE_COLOR }} />
                No face {typeof parts.noFace === 'number' ? `${parts.noFace}%` : '-'}
              </span>
            </div>
            <span className="eng-headline-risk">
              At-risk count:{' '}
              <strong className="mono">{atRisk == null ? '-' : atRisk}</strong>
            </span>
          </div>

          {/* The base line (plan 7.1): R and N come from the page's feelings
              hook, the only source of a readings count. While that route
              has no answer the line shows only the students count; with no
              base at all there is no line. */}
          {hasBase && (
            <p className="eng-headline-base mono">
              {typeof readings === 'number'
                ? `Based on ${readings} readings from ${baseCount} student${baseCount === 1 ? '' : 's'}.`
                : `Based on ${baseCount} student${baseCount === 1 ? '' : 's'}.`}
            </p>
          )}
        </>
      )}
    </EngagementChartCard>
  );
}
