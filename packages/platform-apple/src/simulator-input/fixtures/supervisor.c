// Runs the real supervisor against real child processes that stand in for the process that sends a contact.
// Prints one JSON line. `after` is how many moves the sender made once the cancel was sent.
#include "Supervisor.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

static _Atomic int *moves;
static int movesAtCancel = -1, cancels;
static _Atomic bool stop;

static void cancelTouch(void *context) {
  (void)context;
  cancels++;
  movesAtCancel = atomic_load(moves);
}

static void sayTo(int link, const char *text) {
  if (write(link, text, strlen(text)) < 0) _exit(9);
}
static void moveForever(void) {
  while (true) {
    atomic_fetch_add(moves, 1);
    usleep(500);
  }
}

static void sender(const char *kind, int link) {
  if (!strncmp(kind, "grant-", 6)) {
    const pid_t parent = getppid();
    if (superviseRequestGrant(link, parent, &stop)) {
      sayTo(link, "D");
      if (superviseLinkLive(link, parent, &stop)) atomic_fetch_add(moves, 1);
      sayTo(link, "E");
    }
    sayTo(link, "{}\n");
    _exit(0);
  }
  if (!strcmp(kind, "second-dies") || !strcmp(kind, "second-completes")) {
    sayTo(link, "DER{\"delivery\":\"complete\"}\n");
    char next;
    if (read(link, &next, 1) != 1) _exit(9);
    sayTo(link, "D");
    if (!strcmp(kind, "second-completes")) sayTo(link, "E{\"delivery\":\"complete\"}\n");
    _exit(0);
  }
  if (!strcmp(kind, "refuses")) sayTo(link, "{\"delivery\":\"none\"}\n");
  if (!strcmp(kind, "takes-it-back")) sayTo(link, "DE{\"delivery\":\"none\"}\n");
  if (!strcmp(kind, "completes")) sayTo(link, "DE{\"delivery\":\"complete\"}\n");
  if (!strcmp(kind, "dies-after-lift")) sayTo(link, "DE");
  if (!strcmp(kind, "dies-with-finger")) {
    sayTo(link, "D");
    raise(SIGKILL);
  }
  if (!strcmp(kind, "hangs-with-finger")) {
    signal(SIGTERM, SIG_IGN);
    sayTo(link, "D");
    moveForever();
  }
  if (!strcmp(kind, "suspended-with-finger")) {
    sayTo(link, "D");
    raise(SIGSTOP);
    moveForever();
  }
  if (!strcmp(kind, "hangs-before-touch")) pause();
  if (!strcmp(kind, "stops") || !strcmp(kind, "stops-by-signal") || !strcmp(kind, "stops-with-data")) {
    sayTo(link, "D");
    superviseAwaitStop(link, getppid(), &stop);
    sayTo(link, "E{\"delivery\":\"cancelled\"}\n");
  }
  if (!strcmp(kind, "reports-then-lingers")) {
    sayTo(link, "DE{\"delivery\":\"complete\"}\n");
    pause();
  }
  _exit(0);
}

// A process that is not our child stands in for a stranger that got the sender's old process id.
static pid_t startStranger(int *release) {
  int ids[2], done[2];
  if (pipe(ids) || pipe(done)) exit(8);
  const pid_t parent = fork();
  if (parent < 0) exit(8);
  if (parent == 0) {
    close(ids[0]);
    close(done[1]);
    const pid_t stranger = fork();
    if (stranger < 0) _exit(8);
    if (stranger == 0) {
      close(ids[1]);
      char byte;
      read(done[0], &byte, 1);
      _exit(0);
    }
    if (write(ids[1], &stranger, sizeof stranger) != sizeof stranger) _exit(9);
    _exit(0);
  }
  close(ids[1]);
  close(done[0]);
  *release = done[1];
  pid_t stranger;
  if (read(ids[0], &stranger, sizeof stranger) != sizeof stranger) exit(8);
  waitpid(parent, NULL, 0);
  return stranger;
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  const char *kind = argv[1];
  signal(SIGPIPE, SIG_IGN);
  signal(SIGCHLD, SIG_DFL);
  moves = mmap(NULL, sizeof *moves, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANON, -1, 0);
  int link[2], host[2];
  if (moves == MAP_FAILED || socketpair(AF_UNIX, SOCK_STREAM, 0, link) || pipe(host)) return 3;
  const bool isStranger = !strncmp(kind, "stranger", 8);
  int release = -1;
  const pid_t child = isStranger ? startStranger(&release) : fork();
  if (child < 0) return 8;
  if (child == 0) {
    // The supervisor must be the only one that holds these: a copy here would hide their end.
    close(link[0]);
    close(host[0]);
    close(host[1]);
    sender(kind, link[1]);
  }
  if (!strcmp(kind, "stranger-with-finger")) sayTo(link[1], "D");
  close(link[1]);
  if (!strcmp(kind, "stops") || !strcmp(kind, "grant-closed")) close(host[1]);
  if (!strcmp(kind, "stops-by-signal") || !strcmp(kind, "grant-stopped")) atomic_store(&stop, true);
  const bool pending = !strcmp(kind, "stops-with-data");
  if (pending) {
    if (write(host[1], "N", 1) != 1) return 9;
    atomic_store(&stop, true);
  }
  const double began = nowMs();
  const Supervision plan = {.sender = child, .link = link[0], .host = host[0], .prepareMs = 300, .contactMs = 300,
                            .stopMs = 300, .stop = &stop, .cancel = cancelTouch};
  Supervised result = supervise(&plan);
  if (pending) {
    close(host[1]);
    char next;
    if (read(host[0], &next, 1) != 1 || next != 'N') return 10;
  }
  if (!strncmp(kind, "second-", 7)) {
    if (!result.reusable || result.fenced || !result.ended || !result.reported) return 7;
    sayTo(link[0], "N");
    result = supervise(&plan);
  }
  const double tookMs = nowMs() - began;
  usleep(50000);
  const int after = cancels ? atomic_load(moves) - movesAtCancel : 0;
  const bool strangerLives = isStranger && kill(child, 0) == 0;
  if (isStranger) close(release);
  printf("{\"armed\":%d,\"ended\":%d,\"stopped\":%d,\"timedOut\":%d,\"fenced\":%d,\"cancels\":%d,\"after\":%d,\"moved\":%d,"
         "\"strangerLives\":%d,\"tookMs\":%.0f,\"report\":%s}\n",
         result.armed, result.ended, result.stopped, result.timedOut, result.fenced, cancels, after, atomic_load(moves) > 0,
         strangerLives, tookMs, result.reported ? result.report : "null");
  return 0;
}
