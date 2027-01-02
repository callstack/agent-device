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

static const double kFrameMs = 8;
// A frame this late turns a tap into a long press and a drag into a jump.
static const double kStallLimitMs = 250;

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
