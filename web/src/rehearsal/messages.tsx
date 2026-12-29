import { getLocale, setLocale, useLocale } from '../locale'

export function LanguageButton() {
  const english = useLocale() === 'en'
  const next = english ? 'zh-CN' : 'en'
  return <button className="language secondary" lang={next} onClick={() => setLocale(next)}>
    {english ? '中文' : 'English'}
  </button>
}

// Only diagnostics owned by setupCheck, voiceSetup and voiceExtract. Never pass
// a device, voice name, path, recording transcript or preview sentence here.
const diagnostics: Record<string, string> = {
  '无法进入控制台，请重试或重新打开程序。': 'Cannot open the console. Try again or restart CueTori.',
  '无法使用音色提取工具。': 'Voice extraction is unavailable.',
  '之前选择的设备不可用，请重新确认输出。': 'The selected device is unavailable. Choose an output again.',
  '操作已停止。': 'Operation stopped.',
  '已停止试听。': 'Preview stopped.',
  '停止失败。': 'Could not stop.',
  '无法停止试听，请关闭试播窗口。': 'Could not stop the preview. Close the rehearsal window.',
  '未能打开浏览器，请复制署名末尾的网址访问官网。': 'Could not open the browser. Copy the link at the end of the credit to visit the official site.',
  '未能打开浏览器，请在微软官网搜索 Visual C++ v14 可再发行组件。': 'Could not open the browser. Search Microsoft for Visual C++ v14 Redistributable.',
  '操作未完成，请重新检查或重启试播。': 'Operation failed. Check again or restart rehearsal.',
  '权重校验失败。请从向导中的下载页获取指定版本的 F16 文件。': 'Weight verification failed. Use the F16 file linked in this guide.',
  '音色文件不兼容。请重新选择提取好的 CosyVoice3 音色。': 'Incompatible voice file. Choose an extracted CosyVoice3 voice.',
  '无法打开音频设备。请检查 Python 组件，或刷新后更换输出设备。': 'Cannot open the audio device. Check Python or refresh and choose a different output.',
  '无法使用 NVIDIA 显卡，请确认驱动已安装且显卡可用。': 'NVIDIA GPU unavailable. Check the hardware and driver.',
  '语音组件或 CUDA 运行库不完整，请检查解压位置及 CUDA 目录。': 'Missing speech or CUDA components. Check the extracted files and CUDA folder.',
  '语音检查失败。请重新检查组件与文件，确认目录可读写。': 'Speech check failed. Verify the files and folder permissions.',
  '配置已存在、已更改或目录不可用。向导不会覆盖已有配置。': 'A configuration exists, changed, or is inaccessible. Setup will leave existing settings untouched.',
  '请将完整 ZIP 重新解压到空目录。分包用户请补齐 Python 组件。': 'Extract the full ZIP to an empty folder or add the Python component.',
  '请将完整 ZIP 重新解压到空目录。分包用户请补齐 Cosy 组件。': 'Extract the full ZIP to an empty folder or add the Cosy component.',
  '请选择文件。': 'Choose a file.',
  '无法列出声卡，请核对 Python 包及 Windows 音频服务。': 'Cannot list audio devices. Check the Python packages and Windows Audio service.',
  '音色和主模型不能是同一个文件。请选择提取好的 GGUF 音色。': 'The voice and main model must be separate files. Choose an extracted GGUF voice.',
  '请先完成当前设备和说话方式的试听。': 'Preview the current device and speaking mode first.',
  '模型导入或保存正在进行，请稍后重试。如模型已更新，请重启向导。': 'Import or save in progress. Retry later. Restart setup if the model changed.',
  '请先检查文件和声卡。': 'Check the files and audio device first.',
  '无法加载语音权重。请重新选择指定的 F16 文件，确认文件可读且显存充足。': 'Cannot load weights. Choose the specified F16 file and check read access and available VRAM.',
  '无法加载参考音色。请重新选择 CosyVoice3 音色，或用 WAV 重新制作。': 'Cannot load the reference voice. Choose another CosyVoice3 voice or recreate it from WAV.',
  '播放设备启动失败。请刷新设备，重新选择输出后再试听。': 'Output failed to start. Refresh devices and select an output before trying again.',
  '语音引擎启动失败。请检查 Cosy 组件、x64 VC++ 运行库、CUDA 和显卡驱动。': 'Speech engine failed to start. Check Cosy, x64 VC++, CUDA and the GPU driver.',
  '语音启动超时。请检查显卡和音频设备后重试。': 'Speech startup timed out. Check your GPU and audio device.',
  '播放不完整，请检查音色和声卡后重试。': 'Playback incomplete. Check the voice and audio device.',
  '请先补齐组件和语音文件，再重新检查。': 'Install the missing components and speech files, then check again.',
  '请刷新并选择有效的输出设备。': 'Refresh and choose an available output.',
  '声卡列表发生变化，请刷新后重新选择。': 'Audio devices changed. Refresh and select the output again.',
  '正在处理上一步，请稍候。': 'The previous step is still running. Please wait.',
  '请选择可读的本地文件或文件夹，网络路径、目录联接和符号链接无法使用。': 'Choose a readable local file or folder. Network paths, junctions and symbolic links are unsupported.',
  '目标文件已经存在，未覆盖。': 'The destination already exists and was left unchanged.',
  '请检查 data/frontend-onnx，移走与模型同名的目录或链接，并确认有读写权限。': 'Check access to data/frontend-onnx and move any folders or links with the model filenames.',
  '下载或校验失败，请重试，或从模型页下载后选择本地目录。': 'Download or verification failed. Retry or download from the model page and choose the local folder.',
  '请确认目录包含指定的两份 INT8 文件，且文件完整。': 'Check that the folder contains both complete INT8 files.',
  '制作音色超时，请把录音裁剪到 5–12 秒后重试。': 'Voice creation timed out. Trim the clip to 5–12 seconds and retry.',
  '无法解码录音，请另存为 PCM WAV。': 'Cannot decode the recording. Export it as PCM WAV.',
  '请选用 3–30 秒的录音。': 'Choose a recording between 3 and 30 seconds.',
  '录音几乎静音，请换一段清晰的人声。': 'The recording is nearly silent. Choose a clear voice clip.',
  '无法加载提取模型，请检查内存和 Cosy 组件。': 'Cannot load the extraction models. Check memory and Cosy components.',
  '无法保存音色，请检查磁盘空间和写入权限。': 'Cannot save the voice. Check disk space and write access.',
  '制作失败，请检查录音、Cosy 组件、x64 VC++ 运行库和磁盘空间。': 'Voice creation failed. Check the recording, Cosy, x64 VC++ runtime and disk space.',
  '试听超时。请检查显卡和音频设备后重试。': 'Preview timed out. Check the GPU and audio device.',
  '试听失败，请检查显存、音色和输出设备后重试。': 'Preview failed. Check VRAM, the voice and the output device.',
  '操作未完成，请检查组件和目录写入权限。': 'Operation failed. Check the installed components and write access.',
  '请选择 3–30 秒、单声道或立体声的普通 PCM 或浮点 WAV，最大 48 MB。文件头或长度异常时，请重新导出标准 PCM WAV。': 'Choose a 3–30 second mono or stereo PCM or float WAV up to 48 MB. If the header or length is invalid, export a standard PCM WAV.',
  '缺少音色提取工具或 ONNX 运行库。请重新解压完整 ZIP，或补齐新版 Cosy 组件。': 'Voice extraction tool or ONNX runtime missing. Extract the full ZIP or install the updated Cosy component.',
  '请填写 1–300 字的录音原文，不含控制符或指令标签。': 'Enter a 1–300 character transcript without control characters or instruction tags.',
  '录音已更改或无法读取，请重新选择 WAV。': 'Recording changed or unreadable. Select the WAV again.',
  '提取模型缺失或校验失败，请重新下载或导入。': 'Extraction models missing or invalid. Download or import them again.',
  '请安装或修复微软 Visual C++ v14（X64），再重新检查。': 'Install or repair Microsoft Visual C++ v14 (X64), then check again.',
  '无法定位 Windows 系统目录。': 'Cannot locate the Windows system folder.',
  '请将完整 ZIP 重新解压到空目录。': 'Extract the full ZIP to an empty folder.',
  '已找到 x64 运行库文件，未验证版本或实际加载。': 'Found the x64 runtime files. Version and loading remain unverified.',
  '已找到 CUDA 12 运行库，未验证显卡。': 'Found the CUDA 12 runtime. GPU availability is unverified.',
  '已找到 Cosy 程序和配套 DLL。': 'Found Cosy and its DLLs.',
  '环境变量 LIVE2D_CUDA_BIN 优先于手选目录。': 'LIVE2D_CUDA_BIN overrides the selected folder.',
  '请选择有读取权限的本地实际目录，避开网络路径、目录联接和符号链接。': 'Choose a readable local folder without network paths, junctions or symbolic links.',
  '未找到 CUDA 12.8，请安装或选择包含运行库的 bin 目录。': 'CUDA 12.8 missing. Install it or select the bin folder containing its runtime.',
  '请核对 CUDA 12.8 安装目录。': 'Check the CUDA 12.8 installation folder.',
  '请更新或移除该变量并重启。': 'Update or remove the variable and restart.',
  '请核对 cudaBin 类型。': 'Check the cudaBin value type.',
  '请检查 Cosy 组件。': 'Check the Cosy component.',
  '请选择提取好的 CosyVoice3 GGUF 音色，不能直接使用 WAV。': 'Select an extracted CosyVoice3 GGUF voice. WAV files must be converted first.',
  '请使用 CosyVoice3 GGUF v3 权重。': 'Use CosyVoice3 GGUF v3 weights.',
  '无法读取文件头，请检查文件权限。': 'Cannot read file header. Check file permissions.',
  '请先核对配置，再重新检查。': 'Verify your configuration and check again.',
  '向导仅检查本地 JSON 配置文件。': 'The guide only checks local JSON configuration files.',
  '无法读取配置，请检查本地路径和权限。': 'Cannot read configuration. Check the local path and permissions.',
  '找不到指定配置，请核对 --config。': 'Configuration file missing. Check --config.',
  '配置无法读取或解析，请核对 JSON 格式与端口。': 'Cannot read or parse configuration. Check the JSON and port.',
  '无法检查默认路径，请核对 config.example.json。': 'Cannot check the default paths. Verify config.example.json.',
  '示例配置无法读取或解析，请核对 config.example.json。': 'Cannot read or parse config.example.json.',
  '已读取本地配置。': 'Local configuration loaded.',
  '按示例路径检查。请复制示例为 config.local.json。': 'Checking example paths. Copy the example to config.local.json.',
  '请安装 Python 组件或核对 python。': 'Install Python or check the python path.',
  '请安装 Cosy 组件或核对 ttsExecutable。': 'Install Cosy or check ttsExecutable.',
  '仅检查 Windows 便携版 Cosy 的运行库，请核对 ttsExecutable。': 'Checks portable Windows Cosy runtimes only. Verify ttsExecutable.',
  '请在 ttsSha256 中填写 64 位十六进制摘要。': 'Set ttsSha256 to a 64-digit hexadecimal digest.',
  '请准备语音权重并核对 ttsModel 与 ttsSha256。': 'Supply speech weights and check ttsModel and ttsSha256.',
  '请准备获授权的参考音色并核对 cosyPrompt。': 'Supply an authorized reference voice and check cosyPrompt.',
  '未指定 device，将使用系统默认输出。直播前请核对。': 'No device specified. Check the system default output before streaming.',
  '已指定输出设备编号，未验证设备是否可用。': 'Output number specified. Device availability is unverified.',
  'device 应为非负整数或 null。': 'Set device to a non-negative integer or null.',
}

export function setupMessage(message: string): string {
  if (getLocale() !== 'en' || !message) return message
  if (Object.hasOwn(diagnostics, message)) return diagnostics[message]
  // The checker can prepend a CUDA override notice or a specific DLL failure.
  return message.split('。').filter(Boolean).map(line => {
    const fixed = diagnostics[line + '。']
    if (fixed) return fixed
    return line
      .replace(/^缺少 (.+)$/, 'Missing $1.')
      .replace(/^无法(?:读取|检查) (.+)$/, 'Cannot inspect $1.')
      .replace(/^(.+) 不是有效的 x64 DLL$/, '$1 is not a valid x64 DLL.')
      .replace(/^请在 (\w+) 中指定本地文件路径$/, 'Set $1 to a local file path.')
      .replace(/^无法检查，请核对 (\w+) 的本地路径和权限$/, 'Check the local path and permissions for $1.')
      .replace(/^已找到 (\w+) 指向的文件$/, 'Found the file specified by $1.')
  }).join(' ')
}
