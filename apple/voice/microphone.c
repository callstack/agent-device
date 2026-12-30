// Copyright 2026 Jason Pearson. Apache-2.0, see LICENSE.
// Adapted from auto-mobile-oss/simee, crates/sim-api/native/app_shim.c
// (30f6345579c3df77e182cce5798fc483b62964c4). Changes for agent-device:
// app-specific one-shot PCM, silence between clips, callback acknowledgments,
// and fixed storage instead of a rotating set of file mappings.
#include <math.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_FRAMES (30 * 48000)
struct clip {
    uint64_t generation;
    size_t count;
    int16_t pcm[MAX_FRAMES];
};
static struct clip audio;
static _Atomic bool active;
static _Atomic unsigned readers;
static _Atomic uint64_t completed;

// A client callback can return after a newer clip has already finished.
static void complete_clip(uint64_t generation) {
    uint64_t previous = atomic_load(&completed);
    while (previous < generation && !atomic_compare_exchange_weak(&completed, &previous, generation)) {}
}

static float sample(const struct clip *s, uint64_t frame, double rate) {
    double pos = frame * 48000.0 / rate;
    if (pos >= s->count) return 0;
    size_t i = (size_t)pos;
    float a = s->pcm[i], b = i + 1 < s->count ? s->pcm[i + 1] : 0;
    return (a + (b - a) * (float)(pos - i)) / 32768.0f;
}

// The poller unpublishes before writing and waits for earlier readers to leave.
// The audio thread never waits or allocates.
static const struct clip *acquire_clip(void) {
    atomic_fetch_add(&readers, 1);
    return atomic_load(&active) ? &audio : NULL;
}
static void release_clip(void) {
    atomic_fetch_sub(&readers, 1);
}
static void render(const struct clip *s, double rate, uint64_t frame, float *dst,
                   unsigned frames, unsigned channels) {
    for (unsigned i = 0; i < frames; ++i) {
        float value = s ? sample(s, frame + i, rate) : 0;
        for (unsigned j = 0; j < channels; ++j) *dst++ = value;
    }
}

#define SIMEE_MIC_BUFFERS 4
#define SIMEE_MIC_BUFFER_FLOATS 8192

// Whether `n` input buffers of `sizes` bytes each fit the scratch.
static bool simee_mic_fits(uint32_t n, const uint32_t *sizes) {
    if (n == 0 || n > SIMEE_MIC_BUFFERS) {
        return false;
    }
    for (uint32_t i = 0; i < n; i++) {
        if (sizes[i] > SIMEE_MIC_BUFFER_FLOATS * sizeof(float)) {
            return false;
        }
    }
    return true;
}

#ifndef SIMEE_APP_SHIM_CORE_ONLY

// ---- the injected half (Apple only) ----

#include <CoreAudioTypes/CoreAudioTypes.h>
#include <dispatch/dispatch.h>
#include <pthread.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#define DYLD_INTERPOSE(_replacement, _replacee)                                                  \
    __attribute__((used)) static struct {                                                        \
        const void *replacement;                                                                 \
        const void *replacee;                                                                    \
    } _interpose_##_replacee __attribute__((section("__DATA,__interpose"))) = {                  \
        (const void *)(unsigned long)&_replacement, (const void *)(unsigned long)&_replacee};

// The HAL's client API is in the simulator's CoreAudio but not in the iOS SDK's headers: declared
// here as macOS's AudioHardware.h has it, and weak, so a runtime without one leaves its interpose
// unbound (that hook is off) instead of failing to load.
typedef UInt32 simee_device_id;
typedef struct { UInt32 selector, scope, element; } simee_property_address;
typedef OSStatus (*simee_io_proc)(simee_device_id, const AudioTimeStamp *, const AudioBufferList *, const AudioTimeStamp *,
                                  AudioBufferList *, const AudioTimeStamp *, void *);
typedef simee_io_proc simee_io_proc_id;
extern OSStatus AudioDeviceCreateIOProcID(simee_device_id, simee_io_proc, void *, simee_io_proc_id *) __attribute__((weak_import));
extern OSStatus AudioDeviceDestroyIOProcID(simee_device_id, simee_io_proc_id) __attribute__((weak_import));
extern OSStatus AudioDeviceStart(simee_device_id, simee_io_proc_id) __attribute__((weak_import));
extern OSStatus AudioObjectGetPropertyData(simee_device_id, const simee_property_address *, UInt32, const void *, UInt32 *, void *)
    __attribute__((weak_import));

// One wrapped IOProc: the app's (its audio stack's) proc, and the input the wrapper hands it in
// place of the device's. The wrapper is registered with the slot as its client data.
#define SIMEE_MIC_PROCS 8
struct simee_mic_proc {
    bool used;
    simee_io_proc proc;
    void *client;
    simee_device_id device;
    simee_io_proc_id id;
    _Atomic double rate;
    uint64_t frame, generation;
    struct {
        UInt32 mNumberBuffers;
        AudioBuffer mBuffers[SIMEE_MIC_BUFFERS];
    } input;
    float scratch[SIMEE_MIC_BUFFERS][SIMEE_MIC_BUFFER_FLOATS];
};
static struct simee_mic_proc g_procs[SIMEE_MIC_PROCS];
// Only control paths take this lock. Neither CoreAudio nor the callback runs under it.
static pthread_mutex_t registry_lock = PTHREAD_MUTEX_INITIALIZER;

static char g_dir[1024];
// The device's sample rate (a property read: at create and start, never in an I/O cycle).
static double simee_mic_rate(simee_device_id device) {
    Float64 rate = 0;
    UInt32 size = sizeof(rate);
    // AudioHardwareBase.h is macOS-only. Use the HAL ABI for nominal sample rate,
    // global scope and the main element without importing the host SDK.
    simee_property_address addr = {'nsrt', 'glob', 0};
    if (AudioObjectGetPropertyData == NULL || AudioObjectGetPropertyData(device, &addr, 0, NULL, &size, &rate) != noErr || !(rate > 0)) {
        return 48000.0;
    }
    return rate;
}

// The I/O cycle: with a source set, the proc gets a copy of the input's layout whose samples come
// from the source; the device's own input buffers are never written. No allocation, lock or
// syscall.
static OSStatus simee_mic_io(simee_device_id device, const AudioTimeStamp *now, const AudioBufferList *in, const AudioTimeStamp *in_time,
                             AudioBufferList *out, const AudioTimeStamp *out_time, void *client) {
    struct simee_mic_proc *p = client;
    uint32_t sizes[SIMEE_MIC_BUFFERS];
    if (!in || !in->mNumberBuffers)
        return p->proc(device, now, in, in_time, out, out_time, p->client);
    if (in->mNumberBuffers > SIMEE_MIC_BUFFERS) return -50;
    for (UInt32 i = 0; i < in->mNumberBuffers; ++i) {
        sizes[i] = in->mBuffers[i].mDataByteSize;
        if (in->mBuffers[i].mNumberChannels > SIMEE_MIC_BUFFER_FLOATS) return -50;
    }
    if (!simee_mic_fits(in->mNumberBuffers, sizes)) return -50;
    const struct clip *s = acquire_clip();
    if (s && p->generation != s->generation) {
        p->generation = s->generation;
        p->frame = 0;
    }
    double rate = atomic_load(&p->rate);
    uint32_t frames = 0;
    p->input.mNumberBuffers = in->mNumberBuffers;
    for (UInt32 i = 0; i < in->mNumberBuffers; i++) {
        const AudioBuffer *b = &in->mBuffers[i];
        uint32_t channels = b->mNumberChannels ? b->mNumberChannels : 1;
        uint32_t bytes = b->mDataByteSize;
        p->input.mBuffers[i] = (AudioBuffer){channels, bytes, p->scratch[i]};
        uint32_t n = bytes / (4 * channels);
        render(s, rate, p->frame, p->scratch[i], n, channels);
        if (n > frames) frames = n;
    }
    uint64_t next = p->frame + frames;
    uint64_t done = s && p->frame * 48000.0 < s->count * rate &&
                    next * 48000.0 >= s->count * rate ? s->generation : 0;
    release_clip();
    OSStatus result = p->proc(device, now, (const AudioBufferList *)&p->input, in_time, out, out_time, p->client);
    if (result == noErr) {
        p->frame = next;
        if (done) complete_clip(done);
    }
    return result;
}

static OSStatus simee_AudioDeviceCreateIOProcID(simee_device_id device, simee_io_proc proc, void *client, simee_io_proc_id *id) {
    struct simee_mic_proc *slot = NULL;
    pthread_mutex_lock(&registry_lock);
    for (int i = 0; proc != NULL && g_dir[0] != '\0' && i < SIMEE_MIC_PROCS && slot == NULL; i++) {
        if (!g_procs[i].used) {
            g_procs[i].used = true;
            g_procs[i].device = device;
            slot = &g_procs[i];
        }
    }
    pthread_mutex_unlock(&registry_lock);
    if (slot == NULL) {
        if (g_dir[0]) return -50;
        return AudioDeviceCreateIOProcID(device, proc, client, id);
    }
    slot->proc = proc;
    slot->client = client;
    slot->frame = slot->generation = 0;
    atomic_store_explicit(&slot->rate, simee_mic_rate(device), memory_order_relaxed);
    OSStatus status = AudioDeviceCreateIOProcID(device, simee_mic_io, slot, id);
    pthread_mutex_lock(&registry_lock);
    if (status != noErr || id == NULL) slot->used = false;
    else slot->id = *id;
    pthread_mutex_unlock(&registry_lock);
    return status;
}
DYLD_INTERPOSE(simee_AudioDeviceCreateIOProcID, AudioDeviceCreateIOProcID)

static OSStatus simee_AudioDeviceStart(simee_device_id device, simee_io_proc_id id) {
    double rate = simee_mic_rate(device);
    pthread_mutex_lock(&registry_lock);
    for (int i = 0; id != NULL && i < SIMEE_MIC_PROCS; i++) {
        if (g_procs[i].used && g_procs[i].device == device && g_procs[i].id == id) {
            atomic_store_explicit(&g_procs[i].rate, rate, memory_order_relaxed);
        }
    }
    pthread_mutex_unlock(&registry_lock);
    return AudioDeviceStart(device, id);
}
DYLD_INTERPOSE(simee_AudioDeviceStart, AudioDeviceStart)

static OSStatus simee_AudioDeviceDestroyIOProcID(simee_device_id device, simee_io_proc_id id) {
    OSStatus status = AudioDeviceDestroyIOProcID(device, id);
    if (status != noErr || id == NULL) return status;
    pthread_mutex_lock(&registry_lock);
    for (int i = 0; i < SIMEE_MIC_PROCS; i++) {
        if (g_procs[i].used && g_procs[i].device == device && g_procs[i].id == id) {
            g_procs[i].id = NULL;
            g_procs[i].used = false;
        }
    }
    pthread_mutex_unlock(&registry_lock);
    return status;
}
DYLD_INTERPOSE(simee_AudioDeviceDestroyIOProcID, AudioDeviceDestroyIOProcID)

#endif

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

static void mark(const char *dir, const char *name) {
    char path[1200];
    snprintf(path, sizeof(path), "%s/%s", dir, name);
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0600);
    if (fd >= 0) close(fd);
}

static void poll_clip(const char *dir) {
    static char last[33];
    char path[1200], id[33] = {0};
    snprintf(path, sizeof(path), "%s/input", dir);
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    struct stat st;
    if (fd < 0 || fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_size < 34 ||
        st.st_size > 32 + (off_t)sizeof(audio.pcm) || st.st_size % 2 || read(fd, id, 32) != 32 ||
        strspn(id, "0123456789abcdef") != 32) {
        if (fd >= 0) close(fd);
        atomic_store(&active, false);
        return;
    }
    if (!strcmp(last, id)) {
        close(fd);
        if (atomic_load(&completed) == audio.generation) {
            atomic_store(&active, false);
            mark(dir, id);
        }
        return;
    }
    atomic_store(&active, false);
    if (atomic_load(&readers)) { close(fd); return; }
    ssize_t bytes = read(fd, audio.pcm, st.st_size - 32);
    close(fd);
    if (bytes != st.st_size - 32) return;
    audio.count = (size_t)bytes / 2;
    audio.generation++;
    memcpy(last, id, sizeof(last));
    atomic_store(&active, true);
}

#ifndef SIMEE_APP_SHIM_CORE_ONLY
__attribute__((constructor)) static void voice_start(void) {
    const char *dir = getenv("AGENT_DEVICE_VOICE_DIR");
    if (!dir || !*dir || strlen(dir) >= sizeof(g_dir)) return;
    snprintf(g_dir, sizeof(g_dir), "%s", dir);
    dispatch_queue_t q = dispatch_queue_create("dev.agent-device.voice", DISPATCH_QUEUE_SERIAL);
    dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, q);
    dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC, 5 * NSEC_PER_MSEC);
    dispatch_source_set_event_handler(timer, ^{ poll_clip(g_dir); });
    dispatch_resume(timer);
    mark(dir, "ready");
}
#endif
