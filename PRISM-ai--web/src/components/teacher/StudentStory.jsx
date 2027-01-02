import useStudentStory from '../../hooks/useStudentStory';
import './StudentStory.css';

// "Tue, 29 December 2026", the app's long date copy. Unparseable dates fall
// back to the raw ISO string so a day line never renders an empty date.
function longDayLabel(iso) {
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

// attendance_records.status is lowercase in the DB (migration 0001 check);
// badges reuse the same lowercase value in the class name and show a
// capitalized word. Unknown statuses are skipped, not invented.
const ATTENDANCE_LABELS = { present: 'Present', late: 'Late', absent: 'Absent' };

// StudentStory renders "The last 14 days" timeline for one pupil. It is
// staff-only by placement (the pupil profile page); no gating here.
//
// THE USER'S RULE for this feature: measurements only, NEVER a judgement.
// No word may conclude anything about the child, so the day lines carry
// facts only: the attendance badge, the attentive and off-camera shares in
// plain words, and the teacher's notes quoted with their author.
export default function StudentStory({ studentId, days = 14 }) {
  const { data, loading, error } = useStudentStory(studentId, { days });

  const storyDays = (data && data.days) || [];

  return (
    <div className="card student-story-card">
      <span className="tape tl" />
      {loading ? (
        <p className="student-story-empty">Loading…</p>
      ) : error ? (
        <p className="student-story-empty">Couldn&apos;t load the story. Refresh the page to try again.</p>
      ) : storyDays.length === 0 ? (
        <p className="student-story-empty">Nothing to show yet. Days appear here once this pupil has attendance, readings or a note.</p>
      ) : (
        <ol className="student-story-list">
          {storyDays.map(function storyDay(day) {
            const attendanceLabel = day.attendance && day.attendance.status
              ? ATTENDANCE_LABELS[day.attendance.status]
              : null;
            const engagement = day.engagement;
            const hasMeasures = Boolean(attendanceLabel)
              || (engagement && engagement.attentivePct != null)
              || (engagement && engagement.offCameraPct > 25)
              || day.notes.length > 0;
            return (
              <li key={day.date} className="student-story-day">
                <span className="student-story-date">{longDayLabel(day.date)}</span>
                {hasMeasures && (
                  <div className="student-story-facts">
                    {attendanceLabel && (
                      <span className={`badge badge-${day.attendance.status} student-story-badge`}>
                        {attendanceLabel}
                      </span>
                    )}
                    {engagement && engagement.attentivePct != null && (
                      <span className="student-story-measure">
                        attentive {engagement.attentivePct} percent of the time with data
                      </span>
                    )}
                    {engagement && engagement.offCameraPct > 25 && (
                      <span className="student-story-measure">
                        off camera {engagement.offCameraPct} percent of the time
                      </span>
                    )}
                  </div>
                )}
                {day.notes.length > 0 && (
                  <div className="student-story-notes">
                    {day.notes.map(function storyNote(note) {
                      return (
                        <p key={note.id} className="student-story-note">
                          <span className="student-story-note-author">{note.author}:</span>{' '}
                          <span className="student-story-note-quote">“{note.body}”</span>
                        </p>
                      );
                    })}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {!loading && !error && (
        <p className="student-story-footnote">Days without a mark, a reading or a note are not shown.</p>
      )}
    </div>
  );
}
