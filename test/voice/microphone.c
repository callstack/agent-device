// cc -std=gnu11 -Wall -Wextra -Werror test/voice/microphone.c -o /tmp/voice-test && /tmp/voice-test
#define SIMEE_APP_SHIM_CORE_ONLY
#include "../../apple/voice/microphone.c"

#define CHECK(condition) do { \
    if (!(condition)) { \
        fprintf(stderr, "Failed at line %d: %s\n", __LINE__, #condition); \
        return EXIT_FAILURE; \
    } \
} while (0)

int main(void) {
    char dir[] = "/tmp/agent-device-test-XXXXXX";
    CHECK(mkdtemp(dir));
    char input[256], ack[256];
    const char *id = "0123456789abcdef0123456789abcdef";
    snprintf(input, sizeof(input), "%s/input", dir);
    snprintf(ack, sizeof(ack), "%s/%s", dir, id);
    uint32_t sizes[] = {16, 32};
    CHECK(simee_mic_fits(2, sizes) && !simee_mic_fits(5, sizes));
    float out[12];
    render(NULL, 48000, 0, out, 6, 2);
    for (unsigned i = 0; i < 12; i++) CHECK(out[i] == 0);
    FILE *file = fopen(input, "wb");
    CHECK(file);
    CHECK(fwrite(id, 1, 32, file) == 32);
    int16_t samples[] = {0, 16384, -16384};
    CHECK(fwrite(samples, 2, 3, file) == 3);
    CHECK(fclose(file) == 0);
    poll_clip(dir);
    const struct clip *s = acquire_clip();
    CHECK(s && s->count == 3);
    render(s, 96000, 0, out, 6, 2);
    CHECK(out[2] == 0.25f && out[3] == 0.25f);
    CHECK(out[4] == 0.5f && out[8] == -0.5f);
    render(s, 48000, 3, out, 6, 2);
    for (unsigned i = 0; i < 12; i++) CHECK(out[i] == 0);
    uint64_t generation = s->generation;
    release_clip();
    complete_clip(generation);
    poll_clip(dir);
    CHECK(!atomic_load(&active) && access(ack, F_OK) == 0);
    complete_clip(generation + 1);
    complete_clip(generation);
    CHECK(atomic_load(&completed) == generation + 1);
    CHECK(unlink(ack) == 0 && unlink(input) == 0 && rmdir(dir) == 0);
}
