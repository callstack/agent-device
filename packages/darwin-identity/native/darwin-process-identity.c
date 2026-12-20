/* The Darwin process-identity observer behind host-kit's one identity owner. */
#include <errno.h>
#include <math.h>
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

static const char *napi_errno_name(int code) {
  switch (code) {
    case EPERM: return "EPERM";
    case EACCES: return "EACCES";
    case ENOENT: return "ENOENT";
    case ESRCH: return "ESRCH";
    case EINVAL: return "EINVAL";
    case ENOMEM: return "ENOMEM";
    case EIO: return "EIO";
    case EOVERFLOW: return "EOVERFLOW";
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
  char *command; /* the escaped, space-joined argv, argc-bounded; NULL when unread */
  /* 'read' | 'denied' | 'failed' | 'gone' | 'malformed' | '' (no argv read attempted) */
  const char *command_outcome;
  int command_errno;
} dpi_observation;

typedef struct {
  char state;
  long long birth_sec;
  long long birth_usec;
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
  out->birth_sec = (long long)info.kp_proc.p_starttime.tv_sec;
  out->birth_usec = (long long)info.kp_proc.p_starttime.tv_usec;
  return 0;
}

static int classify_errno(int code) {
  if (code == ENOENT || code == ESRCH) return 0;
  if (code == EPERM || code == EACCES) return 1;
  return 2;
}

/* Parses one KERN_PROCARGS2 buffer: [int32 argc][executable path][alignment NULs][argv×argc]
 * [environment…]. Validation precedes every pointer advance; the environment tail stays unreachable. */
static char *parse_args_buffer(const char *buffer, size_t length, const char **outcome,
                               int *errno_code) {
  *outcome = "malformed";
  *errno_code = 0;
  if (length < sizeof(int) + DPI_PATH_ALIGN) return NULL;
  int argc = 0;
  memcpy(&argc, buffer, sizeof(argc));
  if (argc <= 0 || argc > 4096) return NULL;
  const char *cursor = buffer + sizeof(int);
  const char *end = buffer + length;
  const char *path_stop = memchr(cursor, '\0', (size_t)(end - cursor));
  if (path_stop == NULL || path_stop == cursor) return NULL;
  size_t path_span = (size_t)(path_stop - cursor) + 1;
  size_t padded = (path_span + DPI_PATH_ALIGN - 1) / DPI_PATH_ALIGN * DPI_PATH_ALIGN;
  if (padded > (size_t)(end - cursor)) return NULL;
  /* The alignment bytes after the path must all be NUL — inconsistent padding is malformed. */
  for (size_t i = path_span; i < padded; i++) {
    if (cursor[i] != '\0') return NULL;
  }
  cursor += padded;
  const char *argv_start = cursor;
  for (int i = 0; i < argc; i++) {
    const char *stop = memchr(cursor, '\0', (size_t)(end - cursor));
    if (stop == NULL) return NULL;
    cursor = stop + 1;
  }
  /* The join keeps argv boundaries reversible: across the validated span, every internal NUL
   * becomes a single-space separator and every byte outside 0x21..0x7e — plus both quotes,
   * backslash and '%' — escapes as %HH. A space is therefore always an argument boundary,
   * empties stay empty segments, and no argument can fake another's shape. The span's final
   * byte is the last argument's NUL, which ends the join, so the output never exceeds three
   * characters per span byte plus the terminating NUL. */
  size_t span = (size_t)(cursor - argv_start);
  if (span > SIZE_MAX / 3) {
    *outcome = "failed";
    *errno_code = EOVERFLOW;
    return NULL;
  }
  static const char HEX[] = "0123456789ABCDEF";
  char *joined = malloc(span * 3);
  if (joined == NULL) {
    *outcome = "failed";
    *errno_code = ENOMEM;
    return NULL;
  }
  size_t out = 0;
  const char *span_end = argv_start + span - 1;
  for (const char *byte = argv_start; byte < span_end; byte++) {
    unsigned char value = (unsigned char)*byte;
    if (value == '\0') {
      joined[out++] = ' ';
    } else if (value >= 0x21 && value <= 0x7e && value != '"' && value != '\'' &&
               value != '\\' && value != '%') {
      joined[out++] = (char)value;
    } else {
      joined[out++] = '%';
      joined[out++] = HEX[value >> 4];
      joined[out++] = HEX[value & 0x0f];
    }
  }
  joined[out] = '\0';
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

/* Maps a failed identity verdict onto the typed outcome: released, malformed, the exact
 * refusal, or a failure. Returns 1 when the observation is settled. */
static int settle_identity_failure(int rc, dpi_observation *out) {
  if (rc == 0) return 0;
  if (rc == -2) out->status = "released";
  else if (rc == -3) out->status = "malformed";
  else {
    out->errno_code = errno;
    int kind = classify_errno(errno);
    out->status = kind == 1 ? "denied" : kind == 0 ? "released" : "failed";
  }
  return 1;
}

static void observe(pid_t pid, dpi_observation *out) {
  memset(out, 0, sizeof(*out));
  if (pid < 1 || pid > 0x7fffffff) {
    out->status = "malformed";
    return;
  }
  dpi_identity first = { 0 };
  int rc = read_identity(pid, &first);
  if (settle_identity_failure(rc, out)) return;
  /* The command is read twice: exec preserves the birth but replaces the argv (XNU's pid version,
   * unexposed by KERN_PROC_PID), so two reads that agree — two consistent failures included —
   * bracket one collection. */
  const char *argv_outcome = "";
  int argv_errno = 0;
  char *command = read_argv(pid, &argv_outcome, &argv_errno);
  const char *second_outcome = "";
  int second_errno = 0;
  char *second_command = read_argv(pid, &second_outcome, &second_errno);
  int consistent = strcmp(second_outcome, argv_outcome) == 0 && second_errno == argv_errno &&
                   ((second_command == NULL) == (command == NULL)) &&
                   (second_command == NULL || strcmp(second_command, command) == 0);
  free(second_command);
  /* The final identity read follows both command samples: the state and the lifetime it
   * reports are the ones the collection bracketed. */
  dpi_identity second = { 0 };
  rc = read_identity(pid, &second);
  if (settle_identity_failure(rc, out)) {
    free(command);
    return;
  }
  if (first.birth_sec != second.birth_sec || first.birth_usec != second.birth_usec ||
      !consistent) {
    free(command);
    out->status = "changed";
    return;
  }
  out->command = command;
  out->command_outcome = argv_outcome;
  out->command_errno = argv_errno;
  out->status = "found";
  out->state = second.state;
  out->birth_sec = second.birth_sec;
  out->birth_usec = second.birth_usec;
}

static void string_property(napi_env env, napi_value target, const char *name,
                            const char *value) {
  napi_value result;
  if (value == NULL) napi_get_null(env, &result);
  else napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &result);
  napi_set_named_property(env, target, name, result);
}

static napi_value observe_js(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, NULL, NULL);
  double pid_value = 0;
  napi_value target = argc > 0 ? args[0] : NULL;
  /* Finiteness and the bound precede the integral cast: casting NaN or an infinity would be
   * undefined behavior, and only a finite in-bound value may be tested for fractionality. */
  if (target == NULL || napi_get_value_double(env, target, &pid_value) != napi_ok ||
      !isfinite(pid_value) || pid_value < 1 || pid_value > 0x7fffffff ||
      pid_value != (double)(long long)pid_value) {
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
  string_property(
      env, result, "commandOutcome",
      observed.command_outcome != NULL ? observed.command_outcome : "");
  string_property(
      env, result, "commandErrno",
      observed.command_errno != 0 ? napi_errno_name(observed.command_errno) : "");
  string_property(env, result, "command", observed.command);
  free(observed.command);
  return result;
}

/* The bounded listing answers either the complete process table or throws: a refusal, an
 * over-limit table, a misaligned or oversized return, growth between the size queries, or an
 * allocation failure all fail closed. A truncated tree is never returned — a partial listing
 * would silently drop descendants from the very tree it exists to prove. */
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
  const size_t capacity = DPI_LIST_MAX_ENTRIES * sizeof(struct kinfo_proc);
  /* The size query can over-report; an estimate past the hard bound is an over-limit table,
   * which the bounded listing refuses rather than truncates. */
  if (length > capacity) {
    napi_throw_error(env, "EOVERFLOW", "the process table exceeds the bounded listing");
    return NULL;
  }
  length -= length % sizeof(struct kinfo_proc);
  if (length == 0) {
    napi_throw_error(env, NULL, "the process listing named no records");
    return NULL;
  }
  const size_t buffered = length;
  char *buffer = calloc(1, buffered);
  if (buffer == NULL) {
    napi_throw_error(env, "ENOMEM", "the process listing could not be buffered");
    return NULL;
  }
  if (sysctl(name, 3, buffer, &length, NULL, 0) != 0) {
    /* A table that grew past the buffer fails here instead of yielding a partial answer. */
    int code = errno;
    free(buffer);
    napi_throw_error(env, napi_errno_name(code), "the process listing could not be read");
    return NULL;
  }
  /* The returned length must name whole records inside the bound before any iteration. */
  if (length > buffered || length > capacity || length % sizeof(struct kinfo_proc) != 0) {
    free(buffer);
    napi_throw_error(env, "EOVERFLOW", "the process listing returned an unusable length");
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
  string_property(env, result, "command", joined);
  free(joined);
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
