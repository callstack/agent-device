// Owns the process that sends a contact, free of any simulator API.
//
// Before spawning, ignore SIGPIPE on closed links and restore SIGCHLD to SIG_DFL for waitpid.
// The sender is a direct child that only this file reaps. The system cannot give its process id to another
// process before that, so a signal can reach nothing else. A cancel is sent only after the sender is gone:
// a sender that was held up can then not go on with its moves.
//
// The sender writes to the link: 'D' right before the touch-down, 'E' after the event that ended the contact,
// optional 'R' when ready for another order, and one line with its report.
// A sender that refuses writes only the report, or 'E' first if it wrote 'D'.
// The sender requests permission ('?') after preparation. Only 'G' authorizes arming.
// After the grant, any byte or the end of the link means stop.
#pragma once

#include <errno.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static const double kReapLimitMs = 1000;
// The input system takes events of two processes from two queues. The last event of the sender goes first.
static const useconds_t kDrainUs = 50000;

typedef struct {
  pid_t sender;
  int link, host;  // the socket to the sender, and the input whose end stops the contact
  double prepareMs, contactMs, stopMs;
  const _Atomic bool *stop;
  void (*cancel)(void *context);
  void *context;
} Supervision;

typedef struct {
  bool requested;
  bool armed, ended;  // 'D' and 'E' arrived
  bool stopped;       // the host asked for the end
  bool timedOut;      // the sender was killed at its deadline
  bool fenced;        // the sender is known to be gone
  bool cancelled;     // this process sent the cancel
  bool reusable;      // the sender finished all work and is waiting for another plan
  bool reported;
  size_t length;
  char report[4096];
} Supervised;

// The sender's side: returns once it must stop. It wakes by itself now and then, and looks whether its
// supervisor still lives. A sender was seen to sleep through a shutdown of the link that met its own write.
static inline bool superviseAwaitStop(int link, pid_t supervisor, const _Atomic bool *finished) {
  struct pollfd input = {.fd = link, .events = POLLIN};
  while (getppid() == supervisor) {
    if (atomic_load(finished)) return false;
    const int ready = poll(&input, 1, 5);
    if (ready > 0 || (ready < 0 && errno != EINTR)) return true;
  }
  return true;
}

static inline double nowMs(void) {
  return clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1e6;
}

// Reads what the sender wrote. Returns false at the end of the link.
static inline bool superviseReceive(int link, int flags, Supervised *result) {
  char bytes[512];
  const ssize_t count = recv(link, bytes, sizeof bytes, flags);
  if (count < 0) return errno == EINTR || errno == EAGAIN;
  for (ssize_t index = 0; index < count && !result->reported; index++) {
    const char byte = bytes[index];
    if (result->length == 0 && byte == '?') result->requested = true;
    else if (result->length == 0 && byte == 'D') result->armed = true;
    else if (result->length == 0 && byte == 'E') result->ended = true;
    else if (result->length == 0 && byte == 'R') result->reusable = true;
    else if (byte == '\n') result->reported = true;
    else if (result->length < sizeof result->report - 1) result->report[result->length++] = byte;
  }
  return count > 0;
}

// Waits for the sender to be gone. `force` kills it, and only while the system says that it is our child.
static inline bool superviseReap(pid_t sender, bool force, double limitMs) {
  if (sender <= 0) return false;
  const double limit = nowMs() + limitMs;
  while (true) {
    const pid_t gone = waitpid(sender, NULL, WNOHANG);
    if (gone == sender) return true;
    if (gone < 0 && errno != EINTR) return false;
    if (gone == 0 && force) {
      kill(sender, SIGKILL);
      force = false;
    }
    if (nowMs() >= limit) return false;
    usleep(1000);
  }
}

static inline bool superviseLinkLive(int link, pid_t parent, const _Atomic bool *stop) {
  struct pollfd input = {.fd = link, .events = POLLIN};
  return getppid() == parent && !atomic_load(stop) && poll(&input, 1, 0) == 0;
}

static inline bool superviseRequestGrant(int link, pid_t parent, const _Atomic bool *stop) {
  char grant;
  return superviseLinkLive(link, parent, stop) && write(link, "?", 1) == 1 &&
    read(link, &grant, 1) == 1 && grant == 'G' && superviseLinkLive(link, parent, stop);
}

static inline Supervised supervise(const Supervision *plan) {
  Supervised result = {0};
  double deadline = nowMs() + plan->prepareMs;
  bool hostEnded = false, open = true;
  while (open && !result.reported) {
    if (!result.stopped && (hostEnded || atomic_load(plan->stop))) {
      result.stopped = true;
      // The sender hears this and ends its own contact. If it does not, the deadline ends the sender.
      send(plan->link, "S", 1, MSG_DONTWAIT);
      deadline = fmin(deadline, nowMs() + plan->stopMs);
    }
    const double left = deadline - nowMs();
    if (left <= 0) {
      result.timedOut = true;
      break;
    }
    struct pollfd inputs[2] = {{.fd = plan->link, .events = POLLIN},
                               {.fd = plan->host, .events = POLLIN}};
    if (poll(inputs, result.stopped ? 1 : 2, (int)ceil(fmin(left, 50))) <= 0) continue;
    if (!result.stopped && inputs[1].revents) {
      char ignored[256];
      const ssize_t count = read(plan->host, ignored, sizeof ignored);
      hostEnded = count == 0 || (count < 0 && errno != EINTR && errno != EAGAIN);
    }
    if (inputs[0].revents) {
      const bool requested = result.requested;
      const bool wasArmed = result.armed;
      open = superviseReceive(plan->link, 0, &result);
      if (!requested && result.requested && !result.stopped && open) {
        struct pollfd host = {.fd = plan->host, .events = POLLIN};
        if (hostEnded || atomic_load(plan->stop) || poll(&host, 1, 0) != 0 ||
            nowMs() >= deadline || send(plan->link, "G", 1, MSG_DONTWAIT) != 1) hostEnded = true;
      }
      if (result.armed && !wasArmed && !result.stopped) deadline = nowMs() + plan->contactMs;
    }
  }
  if (result.reusable && result.reported && result.armed && result.ended && !result.stopped) return result;
  // A sender that reported exits by itself. Any other is dead, or must not go on.
  result.fenced = superviseReap(plan->sender, !result.reported, kReapLimitMs) ||
    (result.reported && superviseReap(plan->sender, true, kReapLimitMs));
  // It may have written 'D' between the deadline and its death.
  for (int read = 0; read < 16 && !result.reported && superviseReceive(plan->link, MSG_DONTWAIT, &result); read++) {}
  result.reusable = false;  // A late R from a reaped sender cannot authorize another order.
  if (result.fenced && result.armed && !result.ended) {
    usleep(kDrainUs);
    plan->cancel(plan->context);
    result.cancelled = true;
  }
  return result;
}
