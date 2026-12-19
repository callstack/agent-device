/*
 * #2376: the Darwin process-identity observer behind host-kit's one identity owner.
 *
 * Two sysctls answer every identity question this repository decides ownership or a signal with:
 *
 *   KERN_PROC_PID    one pid's explicit state (p_stat) and microsecond birth (p_starttime), plus
 *                    its parent. A zombie is the explicit SZOMB state, never a correlation.
 *   KERN_PROCARGS2   the process's argv, bounded by the buffer's own argc: the executable path,
 *                    alignment padding, then exactly argc NUL-terminated argv strings. The
 *                    environment tail is never read, copied, or returned.
 *
 * The argv read is bracketed by two identity reads of the same lifetime: when the birth or the
 * state moved between the brackets, the pid changed hands mid-read and the answer is `changed`,
 * never a mixture of two lifetimes. Missing, denied, malformed and failed reads stay distinct;
 * none of them ever fabricates a state, a birth, or a command.
 *
 * Built as a universal (arm64 + x86_64) N-API bundle by scripts/build-darwin-process-identity.mjs
 * during `pnpm build` on macOS, so the published package ships a prebuilt binary and a consumer
 * install compiles nothing. Loaded only on darwin, only through host-process.ts.
 */
#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/sysctl.h>
#include <sys/types.h>

#include <node_api.h>

/* The kernel's explicit process states this observer distinguishes (sys/proc.h). */
#define DPI_STATE_ZOMBIE 5

/* The answer of one observation, as a C struct before it becomes a JS object. */
typedef struct {
  /* 'found' | 'released' | 'denied' | 'failed' | 'changed' | 'malformed' */
  const char *status;
  char state;           /* the explicit state as a process-table character; '\0' when unread */
  long long birth_sec;
  long long birth_usec;
  int ppid;
  char *command;      /* argc-bounded argv joined with spaces; NULL when unread */
} dpi_observation;

/* The kernel's explicit states, spelled as the process table spells them. SZOMB is the only
 * zombie; every other described state is an alive one. */
static char state_char(int p_stat) {
  switch (p_stat) {
    case 2: return 'R';  /* SRUN */
    case 4: return 'T';  /* SSTOP */
    case 5: return 'Z';  /* SZOMB */
    default: return 'S'; /* SSLEEP and every other alive state */
  }
}

static int read_identity(pid_t pid, dpi_observation *out) {
  int name[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, (int)pid};
  struct kinfo_proc info;
  memset(&info, 0, sizeof(info));
  size_t length = sizeof(info);
  if (sysctl(name, 4, &info, &length, NULL, 0) != 0) return -1;
  out->state = state_char((unsigned char)info.kp_proc.p_stat);
  out->birth_sec = (long long)info.kp_proc.p_starttime.tv_sec;
  out->birth_usec = (long long)info.kp_proc.p_starttime.tv_usec;
  out->ppid = info.kp_eproc.e_ppid;
  return 0;
}

/* errno class of a failed sysctl: the caller maps it to the typed outcome. */
static int last_errno() { return errno; }

/*
 * Reads the argv block and joins exactly the argc strings the buffer declares. The layout is
 * [int32 argc][executable path][alignment padding][argv[0..argc-1]]; the padding after the path
 * is skipped, and the environment tail after argv is never touched. Returns a malloc'd joined
 * string, or NULL when the block is missing or malformed.
 */
static char *read_argv(pid_t pid) {
  int name[3] = {CTL_KERN, KERN_PROCARGS2, (int)pid};
  size_t length = 0;
  if (sysctl(name, 3, NULL, &length, NULL, 0) != 0 || length <= (size_t)sizeof(int)) return NULL;
  char *buffer = calloc(1, length);
  if (buffer == NULL) return NULL;
  if (sysctl(name, 3, buffer, &length, NULL, 0) != 0) {
    free(buffer);
    return NULL;
  }
  int argc = 0;
  memcpy(&argc, buffer, sizeof(argc));
  if (argc <= 0 || argc > 4096) {
    free(buffer);
    return NULL;
  }
  char *cursor = buffer + sizeof(argc);
  char *end = buffer + length;
  cursor = memchr(cursor, '\0', (size_t)(end - cursor)); /* the executable path */
  if (cursor == NULL) {
    free(buffer);
    return NULL;
  }
  cursor++;
  while (cursor < end && *cursor == '\0') cursor++; /* alignment padding after the path */
  size_t joined_length = 1;
  for (int i = 0; i < argc; i++) {
    char *stop = memchr(cursor, '\0', (size_t)(end - cursor));
    if (stop == NULL) {
      free(buffer);
      return NULL;
    }
    joined_length += (size_t)(stop - cursor) + 1;
    cursor = stop + 1;
  }
  char *joined = malloc(joined_length);
  if (joined == NULL) {
    free(buffer);
    return NULL;
  }
  joined[0] = '\0';
  cursor = buffer + sizeof(argc);
  cursor = memchr(cursor, '\0', (size_t)(end - cursor)) + 1;
  while (cursor < end && *cursor == '\0') cursor++;
  size_t offset = 0;
  for (int i = 0; i < argc; i++) {
    char *stop = memchr(cursor, '\0', (size_t)(end - cursor));
    size_t span = (size_t)(stop - cursor);
    if (i > 0) joined[offset++] = ' ';
    memcpy(joined + offset, cursor, span);
    offset += span;
    cursor = stop + 1;
  }
  joined[offset] = '\0';
  free(buffer);
  return joined;
}

static void observe(pid_t pid, dpi_observation *out) {
  memset(out, 0, sizeof(*out));
  if (pid < 1 || pid > 0x7fffffff) {
    out->status = "failed";
    return;
  }
  if (read_identity(pid, out) != 0) {
    int code = last_errno();
    if (code == ENOENT || code == ESRCH) {
      out->status = "released";
      return;
    }
    if (code == EPERM || code == EACCES) {
      out->status = "denied";
      return;
    }
    out->status = "failed";
    return;
  }
  long long sealed_sec = out->birth_sec;
  long long sealed_usec = out->birth_usec;
  int sealed_state = out->state;
  out->command = read_argv(pid);
  dpi_observation after;
  memset(&after, 0, sizeof(after));
  if (read_identity(pid, &after) != 0 || after.birth_sec != sealed_sec ||
      after.birth_usec != sealed_usec || after.state != sealed_state) {
    /* The pid changed hands or stopped being describable between the brackets. */
    free(out->command);
    out->command = NULL;
    out->status = "changed";
    out->state = '\0';
    out->birth_sec = 0;
    out->birth_usec = 0;
    out->ppid = 0;
    return;
  }
  out->status = "found";
}

static napi_value make_string(napi_env env, const char *value) {
  napi_value result;
  napi_create_string_utf8(env, value == NULL ? "" : value, NAPI_AUTO_LENGTH, &result);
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
  napi_value status;
  napi_create_string_utf8(env, observed.status, NAPI_AUTO_LENGTH, &status);
  napi_set_named_property(env, result, "status", status);
  napi_value state;
  napi_create_string_utf8(env, observed.state ? (const char[]){ observed.state, 0 } : "",
                          NAPI_AUTO_LENGTH, &state);
  napi_set_named_property(env, result, "state", state);
  napi_value birth_sec;
  napi_create_double(env, (double)observed.birth_sec, &birth_sec);
  napi_set_named_property(env, result, "birthSec", birth_sec);
  napi_value birth_usec;
  napi_create_int32(env, (int32_t)observed.birth_usec, &birth_usec);
  napi_set_named_property(env, result, "birthUsec", birth_usec);
  napi_value ppid;
  napi_create_int32(env, observed.ppid, &ppid);
  napi_set_named_property(env, result, "ppid", ppid);
  napi_value command;
  if (observed.command == NULL) {
    napi_get_null(env, &command);
  } else {
    command = make_string(env, observed.command);
  }
  napi_set_named_property(env, result, "command", command);
  free(observed.command);
  return result;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_value fn;
  napi_create_function(env, "observe", NAPI_AUTO_LENGTH, observe_js, NULL, &fn);
  napi_set_named_property(env, exports, "observe", fn);
  return exports;
}

NAPI_MODULE(darwin_process_identity, init)
