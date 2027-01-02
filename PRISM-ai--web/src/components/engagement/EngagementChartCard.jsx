// EngagementChartCard: the shared shell every attention chart on the
// Engagement redesign sits in (plan section 10). Heading, caption, note and
// a children slot; each chart renders its own loading, error with retry and
// empty states inside the body, so one failing route can never blank the
// other cards. The card carries the sideways-growth guard the other chart
// cards use (overflow-x: clip and min-width: 0), so a wide chart can never
// push the page wide.
import './EngagementChartCard.css';

export default function EngagementChartCard({ title, subtitle, children, footer }) {
  return (
    <section className="card engagement-chart-card">
      <header className="engagement-chart-card-head">
        <h3 className="engagement-chart-card-title">{title}</h3>
        {subtitle ? <p className="engagement-chart-card-subtitle">{subtitle}</p> : null}
      </header>
      <div className="engagement-chart-card-body">{children}</div>
      {footer ? <p className="engagement-chart-card-footer">{footer}</p> : null}
    </section>
  );
}
