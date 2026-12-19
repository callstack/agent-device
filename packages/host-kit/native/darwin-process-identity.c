/*
 * #2376: the Darwin process-identity observer behind host-kit's one identity owner.
 *
 * KERN_PROC_PID answers the explicit state and microsecond birth; the record is verified before
 * it is believed (whole-record length, matching p_pid, valid birth, a documented state — an
 * unknown state is malformed, never a guessed alive). KERN_PROCARGS2 answers the argv: the
 * buffer is [int32 argc][path padded to the pointer width][argv×argc][environment…], the argv
 * offset is computed from the path's own length, and exactly argc strings are read, so the
 * environment is never reachable. The command is read twice around the identity bracket: exec
 * preserves the birth but replaces the argv, and a collection that moved answers `changed`.
 * Missing, denied (exact errno), failed, malformed and changed stay distinct; nothing
 * fabricates a state, a birth, or a command.
 *
 * Built universal (arm64 + x86_64) by scripts/build-darwin-process-identity.mjs during
 * `pnpm build` on macOS; the published package ships the prebuilt binary. Darwin-only.
 */
#include <errno.h>
#include <stddef.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/proc.h>
#include <sys/sysctl.h>
#include <sys/types.h>

#include <node_api.h>

/* The kernel's documented states: SZOMB is the only zombie; SIDL and every other value unknown. */
#define DPI_STATE_LIVE_RUN SRUN
#define DPI_STATE_LIVE_SLEEP SSLEEP
#define DPI_STATE_LIVE_STOP SSTOP
#define DPI_STATE_ZOMBIE SZOMB

#define DPI_LIST_MAX_ENTRIES 32768

/* XNU aligns the path region to the target's pointer width (exec_extract_strings); every
 * process on supported macOS is 64-bit, so the width is eight. */
#define DPI_PATH_ALIGN 8

/* The exact errno name the C library reports, for the typed refusal channel. */
static const char *napi_errno_name(int code) {
  switch (code) {
    case EPERM: return "EPERM";
    case EACCES: return "EACCES";
    case ENOENT: return "ENOENT";
    case ESRCH: return "ESRCH";
    case EINVAL: return "EINVAL";
    case ENOMEM: return "ENOMEM";
    case EIO: return "EIO";
    default: return "EOTHER";
  }
}

typedef struct {
  /* 'found' | 'released' | 'denied' | 'failed' | 'changed' | 'malformed' — the identity read's */
  const char *status;
  int errno_code; /* the exact errno of the refused or failed operation; 0 when none */
  char state;              /* 'R' | 'S' | 'T' | 'Z' when found; '\0' otherwise */
  long long birth_sec;
  long long birth_usec;
  int ppid;
  char *command; /* argc-bounded argv joined with spaces; NULL when unread */
  /* 'read' | 'denied' | 'failed' | 'gone' | 'malformed' | '' (no argv read attempted) */
  const char *command_outcome;
  int command_errno;
} dpi_observation;

typedef struct {
  int ok;
  int errno_code;
  char state;
  long long birth_sec;
  long long birth_usec;
  int ppid;
} dpi_identity;

static int read_identity(pid_t pid, dpi_identity *out) {
  int name[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, (int)pid};
  struct kinfo_proc info;
  memset(&info, 0, sizeof(info));
  size_t length = sizeof(info);
  if (sysctl(name, 4, &info, &length, NULL, 0) != 0) return -1;
  if (length == 0) return -2;
  if (length < sizeof(info)) return -3;
  if (info.kp_proc.p_pid != pid) return -3;
  if (info.kp_proc.p_starttime.tv_usec < 0 || info.kp_proc.p_starttime.tv_usec >= 1000000)
    return -3;
  if (info.kp_proc.p_starttime.tv_sec <= 0) return -3;
  unsigned char stat = (unsigned char)info.kp_proc.p_stat;
  if (stat == DPI_STATE_LIVE_RUN) out->state = 'R';
  else if (stat == DPI_STATE_LIVE_SLEEP) out->state = 'S';
  else if (stat == DPI_STATE_LIVE_STOP) out->state = 'T';
  else if (stat == DPI_STATE_ZOMBIE) out->state = 'Z';
  else return -3;
  out->ok = 1;
  out->birth_sec = (long long)info.kp_proc.p_starttime.tv_sec;
  out->birth_usec = (long long)info.kp_proc.p_starttime.tv_usec;
  out->ppid = info.kp_eproc.e_ppid;
  return 0;
}

static int classify_errno(int code) {
  if (code == ENOENT || code == ESRCH) return 0;
  if (code == EPERM || code == EACCES) return 1;
  return 2;
}

/* Parses one KERN_PROCARGS2 buffer: [int32 argc][executable path][alignment NULs][argv×argc]
 * [environment…]. Every length and every NUL is validated before any pointer advances, the
 * padding must agree with the pointer-width rule, and exactly argc strings are read — the
 * environment tail stays unreachable. *outcome receives the typed result; *errno_code the exact
 * errno when a sysctl read met one. Returns a malloc'd joined string, or NULL. */
static char *parse_args_buffer(const char *buffer, size_t length, const char **outcome,
                               int *errno_code) {
  *outcome = "malformed";
  *errno_code = 0;
  /* The smallest honest buffer: argc plus a path region of at least one alignment unit. */
  if (length < sizeof(int) + DPI_PATH_ALIGN) return NULL;
  int argc = 0;
  memcpy(&argc, buffer, sizeof(argc));
  if (argc <= 0 || argc > 4096) return NULL;
  const char *cursor = buffer + sizeof(int);
  const char *end = buffer + length;
  const char *path_stop = memchr(cursor, '\0', (size_t)(end - cursor));
  if (path_stop == NULL) return NULL;
  size_t path_span = (size_t)(path_stop - cursor) + 1;
  size_t padded = (path_span + DPI_PATH_ALIGN - 1) / DPI_PATH_ALIGN * DPI_PATH_ALIGN;
  if ((size_t)(cursor + padded - buffer) > length) return NULL;
  /* The alignment bytes after the path must all be NUL — inconsistent padding is malformed. */
  for (size_t i = path_span; i < padded; i++) {
    if (cursor[i] != '\0') return NULL;
  }
  cursor += padded;
  /* Locate every string before joining: each needs its NUL inside the buffer. */
  const char *stops[4096];
  size_t joined_length = 1;
  for (int i = 0; i < argc; i++) {
    const char *stop = memchr(cursor, '\0', (size_t)(end - cursor));
    if (stop == NULL) return NULL;
    stops[i] = cursor;
    joined_length += (size_t)(stop - cursor) + 1;
    cursor = stop + 1;
  }
  char *joined = malloc(joined_length);
  if (joined == NULL) {
    *outcome = "failed";
    *errno_code = ENOMEM;
    return NULL;
  }
  joined[0] = '\0';
  size_t offset = 0;
  for (int i = 0; i < argc; i++) {
    const char *stop = memchr(stops[i], '\0', (size_t)(end - stops[i]));
    size_t span = (size_t)(stop - stops[i]);
    if (i > 0) joined[offset++] = ' ';
    memcpy(joined + offset, stops[i], span);
    offset += span;
  }
  joined[offset] = '\0';
  *outcome = "read";
  return joined;
}

static char *read_argv(pid_t pid, const char **outcome, int *errno_code) {
  *outcome = "";
  *errno_code = 0;
  int name[3] = {CTL_KERN, KERN_PROCARGS2, (int)pid};
  size_t length = 0;
  if (sysctl(name, 3, NULL, &length, NULL, 0) != 0) {
    int code = errno;
    int kind = classify_errno(code);
    *outcome = kind == 1 ? "denied" : kind == 0 ? "gone" : "failed";
    *errno_code = code;
    return NULL;
  }
  /* The size query may over-report; every string must still carry its NUL inside the returned
   * length, and observe()'s second read catches a collection that races an exec. */
  char *buffer = calloc(1, length == 0 ? 1 : length);
  if (buffer == NULL) {
    *outcome = "failed";
    *errno_code = ENOMEM;
    return NULL;
  }
  if (sysctl(name, 3, buffer, &length, NULL, 0) != 0) {
    int code = errno;
    int kind = classify_errno(code);
    free(buffer);
    *outcome = kind == 1 ? "denied" : kind == 0 ? "gone" : "failed";
    *errno_code = code;
    return NULL;
  }
  char *joined = parse_args_buffer(buffer, length, outcome, errno_code);
  free(buffer);
  return joined;
}

static void observe(pid_t pid, dpi_observation *out) {
  memset(out, 0, sizeof(*out));
  if (pid < 1 || pid > 0x7fffffff) {
    out->status = "malformed";
    return;
  }
  dpi_identity first;
  memset(&first, 0, sizeof(first));
  int rc = read_identity(pid, &first);
  if (rc != 0) {
    if (rc == -2) {
      out->status = "released";
      return;
    }
    if (rc == -3) {
      out->status = "malformed";
      return;
    }
    int code = errno;
    int kind = classify_errno(code);
    out->errno_code = code;
    out->status = kind == 1 ? "denied" : kind == 0 ? "released" : "failed";
    return;
  }
  const char *argv_outcome = "";
  int argv_errno = 0;
  out->command = read_argv(pid, &argv_outcome, &argv_errno);
  dpi_identity second;
  memset(&second, 0, sizeof(second));
  rc = read_identity(pid, &second);
  if (rc != 0) {
    free(out->command);
    out->command = NULL;
    if (rc == -2) {
      out->status = "released";
      return;
    }
    if (rc == -3) {
      out->status = "malformed";
      return;
    }
    int code = errno;
    int kind = classify_errno(code);
    out->errno_code = code;
    out->status = kind == 1 ? "denied" : kind == 0 ? "released" : "failed";
    return;
  }
  if (second.birth_sec != first.birth_sec || second.birth_usec != first.birth_usec) {
    free(out->command);
    out->command = NULL;
    out->status = "changed";
    return;
  }
  /* Exec preserves the birth but replaces the argv (XNU's pid version, unexposed by
   * KERN_PROC_PID), so the command is read twice: two reads that agree bracket one collection. */
  const char *second_outcome = "";
  int second_errno = 0;
  char *second_command = read_argv(pid, &second_outcome, &second_errno);
  int consistent = strcmp(second_outcome, argv_outcome) == 0 && second_errno == argv_errno &&
                   ((second_command == NULL) == (out->command == NULL)) &&
                   (second_command == NULL || strcmp(second_command, out->command) == 0);
  free(second_command);
  if (!consistent) {
    free(out->command);
    out->command = NULL;
    out->status = "changed";
    return;
  }
  out->command_outcome = argv_outcome;
  out->command_errno = argv_errno;
  /* The state reported is the second read's: the current explicit state of the bracketed birth. */
  out->status = "found";
  out->state = second.state;
  out->birth_sec = second.birth_sec;
  out->birth_usec = second.birth_usec;
  out->ppid = second.ppid;
}

static napi_value string_property(napi_env env, napi_value target, const char *name,
                                  const char *value) {
  napi_value result;
  napi_create_string_utf8(env, value == NULL ? "" : value, NAPI_AUTO_LENGTH, &result);
  napi_set_named_property(env, target, name, result);
  return result;
}

static napi_value observe_js(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  double pid_value = 0;
  napi_value target = argc > 0 ? args[0] : NULL;
  if (target == NULL || napi_get_value_double(env, target, &pid_value) != napi_ok ||
      pid_value != (double)(long long)pid_value || pid_value < 1 || pid_value > 0x7fffffff) {
    napi_throw_type_error(env, NULL, "pid must be a positive 32-bit integer");
    return NULL;
  }
  dpi_observation observed;
  observe((pid_t)pid_value, &observed);

  napi_value result;
  napi_create_object(env, &result);
  string_property(env, result, "status", observed.status);
  string_property(env, result, "errno",
                  observed.errno_code != 0 ? napi_errno_name(observed.errno_code) : "");
  string_property(env, result, "state",
                  observed.state != '\0' ? (const char[]){ observed.state, 0 } : "");
  char birth[32];
  birth[0] = '\0';
  if (strcmp(observed.status, "found") == 0)
    snprintf(birth, sizeof(birth), "%lld:%lld", observed.birth_sec, observed.birth_usec);
  string_property(env, result, "birth", birth);
  string_property(env, result, "commandOutcome", observed.command_outcome);
  string_property(
      env, result, "commandErrno",
      observed.command_errno != 0 ? napi_errno_name(observed.command_errno) : "");
  napi_value command;
  if (observed.command == NULL) {
    napi_get_null(env, &command);
  } else {
    napi_create_string_utf8(env, observed.command, NAPI_AUTO_LENGTH, &command);
  }
  napi_set_named_property(env, result, "command", command);
  free(observed.command);
  return result;
}

static napi_value list_js(napi_env env, napi_callback_info info) {
  int name[3] = {CTL_KERN, KERN_PROC, KERN_PROC_ALL};
  size_t length = 0;
  if (sysctl(name, 3, NULL, &length, NULL, 0) != 0) {
    char message[64];
    snprintf(message, sizeof(message), "the process listing was refused (%s)",
             napi_errno_name(errno));
    napi_throw_error(env, napi_errno_name(errno), message);
    return NULL;
  }
  size_t capacity = DPI_LIST_MAX_ENTRIES * sizeof(struct kinfo_proc);
  if (length > capacity) length = capacity;
  length -= length % sizeof(struct kinfo_proc);
  if (length == 0) {
    napi_throw_error(env, NULL, "the process listing named no records");
    return NULL;
  }
  char *buffer = calloc(1, length);
  if (buffer == NULL) {
    napi_throw_error(env, "ENOMEM", "the process listing could not be buffered");
    return NULL;
  }
  if (sysctl(name, 3, buffer, &length, NULL, 0) != 0) {
    int code = errno;
    free(buffer);
    napi_throw_error(env, napi_errno_name(code), "the process listing could not be read");
    return NULL;
  }
  size_t count = length / sizeof(struct kinfo_proc);
  napi_value entries;
  napi_create_array_with_length(env, count, &entries);
  for (size_t i = 0; i < count; i++) {
    struct kinfo_proc *info = ((struct kinfo_proc *)buffer) + i;
    napi_value entry;
    napi_create_object(env, &entry);
    napi_value pid;
    napi_create_int32(env, info->kp_proc.p_pid, &pid);
    napi_set_named_property(env, entry, "pid", pid);
    napi_value ppid;
    napi_create_int32(env, info->kp_eproc.e_ppid, &ppid);
    napi_set_named_property(env, entry, "ppid", ppid);
    napi_set_element(env, entries, (uint32_t)i, entry);
  }
  free(buffer);
  return entries;
}

/* The test seam: the production parser over one supplied buffer. */
static napi_value parse_buffer_js(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  if (argc < 1) {
    napi_throw_type_error(env, NULL, "parseBuffer expects a buffer");
    return NULL;
  }
  void *data = NULL;
  size_t length = 0;
  napi_typedarray_type type;
  if (napi_get_typedarray_info(env, args[0], &type, &length, &data, NULL, NULL) != napi_ok ||
      type != napi_uint8_array) {
    napi_throw_type_error(env, NULL, "parseBuffer expects a Uint8Array");
    return NULL;
  }
  const char *outcome = "malformed";
  int errno_code = 0;
  char *joined = parse_args_buffer((const char *)data, length, &outcome, &errno_code);
  napi_value result;
  napi_create_object(env, &result);
  string_property(env, result, "outcome", outcome);
  string_property(env, result, "errno", errno_code != 0 ? napi_errno_name(errno_code) : "");
  napi_value command;
  if (joined == NULL) {
    napi_get_null(env, &command);
  } else {
    napi_create_string_utf8(env, joined, NAPI_AUTO_LENGTH, &command);
    free(joined);
  }
  napi_set_named_property(env, result, "command", command);
  return result;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "observe", NAPI_AUTO_LENGTH, observe_js, NULL, &fn);
  napi_set_named_property(env, exports, "observe", fn);
  napi_create_function(env, "list", NAPI_AUTO_LENGTH, list_js, NULL, &fn);
  napi_set_named_property(env, exports, "list", fn);
  napi_create_function(env, "parseBuffer", NAPI_AUTO_LENGTH, parse_buffer_js, NULL, &fn);
  napi_set_named_property(env, exports, "parseBuffer", fn);
  return exports;
}

NAPI_MODULE(darwin_process_identity, init)
