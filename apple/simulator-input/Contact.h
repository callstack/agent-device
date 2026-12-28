// The timing rules of one contact, free of any simulator API. All times are milliseconds of one clock.
#pragma once

#include <math.h>
#include <stdbool.h>
#include <stddef.h>

typedef struct {
  double x, y, ms;
} ContactPoint;

// How long an app answer may take and still count as prompt. The app's own answer before the touch
// sets it, within these bounds. A higher cap hides the stalls that the settled lift exists to see.
static const double kPromptCapMs = 24;
static const double kPromptFloorMs = 16;
static const double kFrameMs = 8;
// The touch-down must have been on screen for two display frames before the app is asked about it.
static const double kShownMs = 40;
static const double kStartLimitMs = 1000;
static const double kSettleLimitMs = 1500;
// Creep before the lift: long enough that only slow moves can shape the release velocity.
static const double kQuietMs = 64;
static const double kNextFrameMs = 17;
static const double kEdgePt = 12;
static const double kCreepPtPerMs = 0.03;
// A frame this late turns a tap into a long press and a drag into a jump.
static const double kStallLimitMs = 250;

static inline double contactPromptLimit(double answerBeforeTouchMs) {
  return fmin(kPromptCapMs, fmax(kPromptFloorMs, 3 * answerBeforeTouchMs));
}

static inline ContactPoint contactPointAt(const ContactPoint *points, size_t count, size_t *segment, double ms) {
  // Elapsed time is monotonic. Skip missed waypoints without replaying them.
  while (*segment < count && ms >= points[*segment].ms) ++*segment;
  if (*segment < count) {
    const ContactPoint from = points[*segment - 1], to = points[*segment];
    const double share = to.ms > from.ms ? fmax(0, ms - from.ms) / (to.ms - from.ms) : 1;
    return (ContactPoint){from.x + (to.x - from.x) * share, from.y + (to.y - from.y) * share, ms};
  }
  return points[count - 1];
}

// The primer that starts the pan and the creep that ends it each take a third of a short path.
static inline double contactEdge(double distance) {
  return fmin(kEdgePt, distance / 3);
}

// Distance along the path: the primer, the travel, then a creep to and fro on the last points.
static inline double contactTravel(double distance, double travelMs, double sinceStartMs) {
  const double edge = contactEdge(distance);
  return edge + (distance - 2 * edge) * fmin(1, fmax(0, sinceStartMs / travelMs));
}
static inline double contactCreep(double distance, double sinceTravelMs) {
  const double edge = contactEdge(distance), phase = fmod(sinceTravelMs * kCreepPtPerMs, 2 * edge);
  return distance - edge + (phase <= edge ? phase : 2 * edge - phase);
}

// Permits the lift once the app has handled the travel and then only slow moves. One prompt answer can
// come between a stall and the touches the stall held back, so a second one, a display frame later, must follow.
typedef struct {
  double promptMs, travelEndedAt, firstPromptAt;
  bool ready;
} SettleGate;

static inline SettleGate settleGate(double promptMs, double travelEndedAt) {
  return (SettleGate){.promptMs = promptMs, .travelEndedAt = travelEndedAt, .firstPromptAt = -1};
}
static inline void settleAnswer(SettleGate *gate, double askedAt, double answeredAt) {
  if (answeredAt - askedAt > gate->promptMs) {
    gate->firstPromptAt = -1;
    gate->ready = false;
  } else if (askedAt < gate->travelEndedAt + kQuietMs) {
    return;
  } else if (gate->firstPromptAt < 0) {
    gate->firstPromptAt = answeredAt;
  } else if (askedAt >= gate->firstPromptAt + kNextFrameMs) {
    gate->ready = true;
  }
}
// `openSince` is when the unanswered question was asked, or negative. A late one keeps the finger down.
static inline bool settleMayLift(const SettleGate *gate, double openSince, double now) {
  return gate->ready && (openSince < 0 || now - openSince <= gate->promptMs);
}
