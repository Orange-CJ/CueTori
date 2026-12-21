#include <cosyvoice.h>
#include <cosyvoice-audio.h>
#include <cosyvoice-frontend.h>
#include <onnxruntime_cxx_api.h>
#include <algorithm>
#include <cmath>
#include <filesystem>
#include <iostream>
#include <string>

// Single job, CPU only. Keep the transcript out of command lines and logs.
int wmain(int argc, wchar_t** argv) {
    std::string text;
    if (argc != 5 || !std::getline(std::cin, text) || text.empty()) return 1;
    auto path = [&](int i) { return std::filesystem::path(argv[i]).u8string(); };
    float* audio = nullptr;
    uint32_t len = 0, rate = 0;
    if (!cosyvoice_audio_load_from_file(path(3).c_str(), &audio, &len, &rate)) return 2;
    if (rate < 8000 || rate > 192000 || len < 3 * rate || len > 30 * rate) return 3;
    float peak = 0;
    for (uint32_t i = 0; i < len; ++i) {
        if (!std::isfinite(audio[i])) return 2;
        peak = std::max(peak, std::abs(audio[i]));
    }
    if (peak < 0.001f) return 4;

    // ORT shares its environment with the frontend in this process.
    Ort::Env env(ORT_LOGGING_LEVEL_WARNING, "cuetori-extract");
    env.DisableTelemetryEvents();
    auto ctx = cosyvoice_frontend_load_from_files(path(1).c_str(), path(2).c_str());
    if (!ctx) return 5;
    auto prompt = cosyvoice_frontend_prompt_speech(ctx, audio, len, rate, text.c_str());
    cosyvoice_audio_free(audio);
    cosyvoice_frontend_free(ctx);
    if (!prompt) return 6;
    bool saved = cosyvoice_prompt_speech_save_to_file(prompt, path(4).c_str());
    cosyvoice_prompt_speech_free(prompt);
    return saved ? 0 : 7;
}
