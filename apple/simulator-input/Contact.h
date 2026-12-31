// The timing rules of one contact, free of any simulator API. All times are milliseconds of one clock.
#pragma once

#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { kMaxContacts = 5 };
typedef struct { double x, y; } Position;
typedef struct {
  double ms;
  size_t fingers;
  Position positions[kMaxContacts];
} ContactFrame;

// Called under the delivery observer lock. Identified lifts must match a distinct down on modern runtimes.
typedef struct {
  uint64_t ids[kMaxContacts];
  unsigned count, lifted, anonymousDowns, anonymousLifts;
} ContactReceipts;

static inline bool recordReceipt(ContactReceipts *r, unsigned fingers, uint64_t id, bool lift, bool legacy) {
  // Both 26.2 and 27.0 can report zero for every finger. Count only within a single phase.
  if (!id) {
    if (!lift) return ++r->anonymousDowns == fingers && !r->count && !r->anonymousLifts;
    return ++r->anonymousLifts == fingers && !r->count && (legacy || r->anonymousDowns == fingers);
  }
  if (r->anonymousDowns || r->anonymousLifts) return false;
  unsigned slot = 0;
  while (slot < r->count && r->ids[slot] != id) ++slot;
  if (slot == r->count) {
    if (r->count >= fingers || (lift && !legacy)) return false;
    r->ids[r->count++] = id;
  }
  if (lift) r->lifted |= 1u << slot;
  return lift ? r->lifted == (1u << fingers) - 1 : r->count == fingers;
}

static inline bool moved(const ContactFrame *a, const ContactFrame *b) {
  for (size_t i = 0; i < a->fingers; i++) {
    if (a->positions[i].x != b->positions[i].x || a->positions[i].y != b->positions[i].y) return true;
  }
  return false;
}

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

static inline ContactFrame frameAt(const ContactFrame *frames, size_t count, size_t *segment, double ms) {
  // All fingers share a clock and a forward-only cursor, including across skipped frames.
  while (*segment < count && ms >= frames[*segment].ms) ++*segment;
  if (*segment == count) return frames[count - 1];
  const ContactFrame *to = &frames[*segment], *from = to - 1;
  const double share = fmax(0, ms - from->ms) / (to->ms - from->ms);
  ContactFrame result = {.ms = ms, .fingers = from->fingers};
  for (size_t i = 0; i < result.fingers; ++i) {
    const Position a = from->positions[i], b = to->positions[i];
    result.positions[i] = (Position){a.x + (b.x - a.x) * share, a.y + (b.y - a.y) * share};
  }
  return result;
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
// A question without an answer proves nothing, so the proof starts anew.
static inline void settleRestart(SettleGate *gate) {
  gate->firstPromptAt = -1;
  gate->ready = false;
}
static inline void settleAnswer(SettleGate *gate, double askedAt, double answeredAt) {
  if (answeredAt - askedAt > gate->promptMs) {
    settleRestart(gate);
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
