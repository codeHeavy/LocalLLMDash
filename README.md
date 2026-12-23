# Local LLM Dashboard (`llama.cpp`)

A zero-dependency, portable local web dashboard for managing `llama.cpp` models, downloads, server options, and GPU/system telemetry on **Windows, macOS, and Linux**.

## Requirements
- **Node.js 18+** (no `npm install` needed — uses only Node.js built-in modules)

## Quick Start
- **Windows**: Double-click `start-dashboard.bat` (or run `node server.mjs`)
- **macOS / Linux**: Run `bash start-dashboard.sh` (or `chmod +x start-dashboard.sh && ./start-dashboard.sh`)

Then open **http://127.0.0.1:8088** in your browser.

## Portable Defaults
| OS | Default Models Folder | Default Binaries Folder |
|---|---|---|
| Windows | `%LOCALAPPDATA%\llama.cpp` | `%LOCALAPPDATA%\llama.cpp\bin` |
| macOS | `~/Library/Caches/llama.cpp` | `~/Library/Caches/llama.cpp/bin` |
| Linux | `~/.cache/llama.cpp` | `~/.cache/llama.cpp/bin` |

If `llama.cpp` is not installed on a new machine, open the **Runtime & Settings** tab and click **Install / Update llama.cpp** to automatically download and install the recommended build for your OS and GPU (Windows CUDA/Vulkan, macOS Apple Silicon Metal, or Linux CUDA/Vulkan).
