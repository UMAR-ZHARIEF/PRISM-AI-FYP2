// standbyState.js: the standby bookkeeping of the AI camera child, moved
// here from server.js so node tests can pin the contract (review W9b,
// finding 9). A child spawned with PRISM_STANDBY=1 announces itself with a
// "[STANDBY] " line and then speaks three kinds of lines; the back end
// tracks two facts (is it a standby child, is its camera open) plus one
// promise (a start that waits for the ready line). Pure state and decisions:
// the caller keeps every side effect (asking, logging, caching child pids).

// The owed start (live walk 2026-12-21): a fresh spawn answers its caller
// at once, but a standby child only OPENS its camera on a /camera/start
// ask, and a fresh spawn cannot ask while the child is still loading its
// models. When the spawn came from a user start or restart (req), the
// enrolment come-back or a camera retry (opts.oweStart), the back end owes
// this child its camera start and asks by itself when the "[STANDBY] ready"
// line arrives; the user must never press Start twice. A crash auto-restart
// spawn owes nothing (nobody asked for a running camera: the child may have
// crashed in standby after an operator stop).
function createStandbyState() {
  return {
    standby: false,      // the child announced a "[STANDBY] " line
    cameraOpen: false,   // the child's camera is open right now
    startOwed: false,    // a start waits for this child's ready line

    // A "[STANDBY] <body>" line from the child. Returns the events the
    // caller reacts to: firstStandby (the child said it is a standby
    // program), open (camera open), closed (camera closed or silent), and
    // ready (models loaded, waiting; the line that consumes an owed start).
    noteLine(body) {
      const events = { firstStandby: false, open: false, closed: false, ready: false };
      if (!this.standby) {
        this.standby = true;
        events.firstStandby = true;
      }
      if (body.startsWith('camera open')) {
        this.cameraOpen = true;
        events.open = true;
      } else if (body.startsWith('camera closed') || body.startsWith('camera silent')) {
        this.cameraOpen = false;
        events.closed = true;
      } else if (body.startsWith('ready')) {
        this.cameraOpen = false;
        events.ready = true;
      }
      return events;
    },

    // The ready line consumes the owed start exactly once: true when this
    // call is the consumption, false when nothing was owed (a later ready
    // line after an open/close cycle, or a spawn that owes nothing).
    consumeOwedStart() {
      if (!this.startOwed) return false;
      this.startOwed = false;
      return true;
    },

    // The newest intent wins (the server twin of standby.py's
    // handle_camera_stop): a stop asked while a start is still pending
    // cancels the owed start, so the camera does not open after the stop.
    stopAsked() {
      this.startOwed = false;
    },

    // The child really exited: the flags belong to that child alone and
    // must not leak into the next one.
    exited() {
      this.standby = false;
      this.cameraOpen = false;
      this.startOwed = false;
    },

    // A fresh child spawns: the flags reset, the owed start armed (or not).
    spawned(oweStart) {
      this.standby = false;
      this.cameraOpen = false;
      this.startOwed = oweStart === true;
    },
  };
}

module.exports = { createStandbyState };
