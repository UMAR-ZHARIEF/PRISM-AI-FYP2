import { Link } from 'react-router-dom';
import { CalendarDays } from 'lucide-react';
import './TeacherWeekCard.css';

// Package TA (feature A): the teacher's "This week" card on the Dashboard,
// placed above "Attendance by Class". One row per class the teacher rule
// allows (homeroom first, the order the hook returns): the week's marks,
// Monday to today. Clicking a class opens Manual Attendance for that class
// today. Rows only link when the class really has a name and year, so a
// data gap can never produce an empty URL segment.
function TeacherWeekCard({ rows, loading, error }) {
  const list = Array.isArray(rows) ? rows : [];

  return (
    <div className="card teacherweek-card">
      <span className="tape tr" />
      <div className="card-header">
        <h2>This week</h2>
        <CalendarDays size={18} aria-hidden="true" />
      </div>
      {loading ? (
        <div className="teacherweek-skeleton">
          <div className="teacherweek-skeleton-line" />
          <div className="teacherweek-skeleton-line short" />
          <div className="teacherweek-skeleton-line" />
        </div>
      ) : error ? (
        <p className="teacherweek-empty">Could not load this week. Please try again.</p>
      ) : list.length === 0 ? (
        <p className="teacherweek-empty">No classes assigned yet.</p>
      ) : (
        <div className="teacherweek">
          {list.map((row) => {
            const counts = (
              <span className="teacherweek-counts mono">
                <span className="teacherweek-count teacherweek-present">{row.present} present</span>
                <span className="teacherweek-count teacherweek-late">{row.late} late</span>
                <span className="teacherweek-count teacherweek-absent">{row.absent} absent</span>
              </span>
            );
            const inner = (
              <>
                <span className="teacherweek-class">{row.label}</span>
                {row.hasMarks ? counts : <span className="teacherweek-nomarks">no marks yet</span>}
              </>
            );
            return row.name && row.year != null ? (
              <Link
                key={row.id}
                to={`/dashboard/attendance/${row.year}/${row.name}`}
                className="teacherweek-row"
                title={`Open Manual Attendance for ${row.label}`}
              >
                {inner}
              </Link>
            ) : (
              <div key={row.id} className="teacherweek-row">
                {inner}
              </div>
            );
          })}
        </div>
      )}
      <p className="teacherweek-caption">Late and absent count every mark of the week, including corrections.</p>
    </div>
  );
}

export default TeacherWeekCard;
