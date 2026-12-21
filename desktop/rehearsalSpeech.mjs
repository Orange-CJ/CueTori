import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { cues } from '../contracts/rehearsal.mjs'

// Fixed script and fixed dialogue. No shell interpolation, user input, output device or audio files.
const render = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$lines = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName System.Speech
$voice = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
  $installed = $voice.GetInstalledVoices([Globalization.CultureInfo]::GetCultureInfo('zh-CN')) |
    Where-Object { $_.Enabled } | Select-Object -First 1
  if (!$installed) { throw 'Missing local Mandarin voice' }
  $voice.SelectVoice($installed.VoiceInfo.Name)
  $voice.Rate = 1
  foreach ($line in $lines) {
    $stream = [IO.MemoryStream]::new()
    try {
      $voice.SetOutputToWaveStream($stream)
      $voice.Speak($line)
      $voice.SetOutputToNull()
      [Console]::WriteLine([Convert]::ToBase64String($stream.ToArray()))
    } finally { $stream.Dispose() }
  }
} finally { $voice.Dispose() }
`

/** @param {AbortSignal} signal */
export function renderRehearsalVoice(signal) {
  const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:SystemRoot|SystemDrive|WINDIR|TEMP|TMP|USERPROFILE|APPDATA|LOCALAPPDATA|ProgramFiles(?:\(x86\))?)$/iu.test(key)))
  return new Promise((resolve, reject) => {
    const child = execFile(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', render], {
      env, timeout: 12000, windowsHide: true, maxBuffer: 6 * 1024 * 1024, signal,
    }, (error, stdout) => {
      if (error) return reject(error)
      const wav = stdout.trim().split(/\r?\n/u).map(line => Buffer.from(line, 'base64'))
      if (wav.length !== cues.length || wav.some(bytes => bytes.toString('ascii', 0, 4) !== 'RIFF'))
        return reject(new Error('Unexpected narration output'))
      resolve(wav)
    })
    child.stdin?.on('error', reject)
    child.stdin?.end(JSON.stringify(cues.map(cue => cue.reply)))
  })
}
