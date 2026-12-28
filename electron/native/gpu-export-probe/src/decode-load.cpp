#define NOMINMAX
#include <windows.h>
#include <pdh.h>
#include <pdhmsg.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <string>
#include <vector>

// Read-only sensor. Emit only the busiest decoder percentage for Electron's
// GPU process, never instance names, other applications' PIDs or paths.
static int sample(PDH_HCOUNTER counter, const std::wstring& prefix) {
    DWORD bytes = 0, count = 0;
    if (PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &bytes, &count, nullptr)
            != PDH_MORE_DATA || bytes == 0 || bytes > 16 * 1024 * 1024) return -1;
    std::vector<PDH_FMT_COUNTERVALUE_ITEM_W> items(1 + bytes / sizeof(PDH_FMT_COUNTERVALUE_ITEM_W));
    if (PdhGetFormattedCounterArrayW(counter, PDH_FMT_DOUBLE, &bytes, &count, items.data())
            != ERROR_SUCCESS) return -1; // Instance churn: retry on the next tick.
    double peak = -1;
    for (DWORD i = 0; i < count; ++i) {
        const auto& item = items[i];
        const auto& value = item.FmtValue;
        if (!item.szName || (value.CStatus != PDH_CSTATUS_VALID_DATA &&
            value.CStatus != PDH_CSTATUS_NEW_DATA) || !std::isfinite(value.doubleValue)) continue;
        if (wcsncmp(item.szName, prefix.c_str(), prefix.size()) == 0 &&
            wcsstr(item.szName, L"_engtype_VideoDecode")) {
            peak = std::max(peak, value.doubleValue);
        }
    }
    return static_cast<int>(std::round(std::min(100.0, peak)));
}

int wmain(int argc, wchar_t** argv) {
    const bool startup = argc == 3 && std::wstring(argv[2]) == L"--startup";
    if (argc != 2 && !startup) return 1;
    const std::wstring pid(argv[1]);
    if (pid.empty() || pid.size() > 10 || pid.find_first_not_of(L"0123456789") != std::wstring::npos)
        return 1;
    const auto prefix = L"pid_" + pid + L"_";
    PDH_HQUERY query = nullptr;
    PDH_HCOUNTER counter = nullptr;
    if (PdhOpenQueryW(nullptr, 0, &query) != ERROR_SUCCESS) return 2;
    if (PdhAddEnglishCounterW(query, L"\\GPU Engine(*)\\Utilization Percentage", 0, &counter)
            != ERROR_SUCCESS || PdhCollectQueryData(query) != ERROR_SUCCESS) {
        PdhCloseQuery(query);
        return 3;
    }
    // Shorten only the first interval for the pre-encode sample. Keep
    // the regular monitor's hysteresis and polling cost unchanged.
    DWORD interval = startup ? 350 : 1000;
    int missing = 0;
    while (missing < 4) {
        Sleep(interval);
        interval = 1000;
        if (PdhCollectQueryData(query) != ERROR_SUCCESS) break;
        const int load = sample(counter, prefix);
        missing = load < 0 ? missing + 1 : 0;
        if (std::printf("%d\n", load) < 0 || std::fflush(stdout) != 0) break;
    }
    PdhCloseQuery(query);
    return 0;
}
