# Run in Windows PowerShell 5.1 with the OneCore Mandarin Huihui and Kangkang voices:
# powershell.exe -NoProfile -File tests/fixtures/fused-media/generate-room-stream-voices.ps1
[CmdletBinding()]
param(
  [string] $OutputDirectory = (Join-Path $PSScriptRoot '../../../.tmp-dsh/two-voice-real-stream')
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime] > $null
[Windows.Media.SpeechSynthesis.SpeechSynthesisStream, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime] > $null
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
$asTask = $asTask.MakeGenericMethod([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])
$sampleRate = [uint32]16000
$ascii = [System.Text.Encoding]::ASCII

function Get-VoicePcm($Voice, [string] $Sentence) {
  $synthesizer = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::new()
  $memory = [System.IO.MemoryStream]::new()
  try {
    $synthesizer.Voice = $Voice
    $task = $asTask.Invoke($null, @($synthesizer.SynthesizeTextToStreamAsync($Sentence)))
    $task.Wait()
    $audio = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($task.Result)
    try { $audio.CopyTo($memory) } finally { $audio.Dispose() }
    $wav = $memory.ToArray()
  } finally {
    $memory.Dispose()
    $synthesizer.Dispose()
  }

  if ($wav.Length -lt 44 -or $ascii.GetString($wav, 0, 4) -ne 'RIFF' -or $ascii.GetString($wav, 8, 4) -ne 'WAVE') {
    throw 'OneCore did not return a WAV file'
  }
  $expectedFormat = $false
  for ($chunk = 12; $chunk + 8 -le $wav.Length; $chunk += 8 + $length + ($length % 2)) {
    $length = [BitConverter]::ToUInt32($wav, $chunk + 4)
    $start = $chunk + 8
    if ($start + $length -gt $wav.Length) { break }
    switch ($ascii.GetString($wav, $chunk, 4)) {
      'fmt ' {
        $expectedFormat = $length -ge 16 -and [BitConverter]::ToUInt16($wav, $start) -eq 1 -and
          [BitConverter]::ToUInt16($wav, $start + 2) -eq 1 -and [BitConverter]::ToUInt32($wav, $start + 4) -eq $sampleRate -and
          [BitConverter]::ToUInt16($wav, $start + 14) -eq 16
      }
      'data' {
        if (!$expectedFormat -or $length -eq 0 -or $length % 2) { throw 'Expected OneCore 16 kHz mono PCM16' }
        $pcm = [byte[]]::new($length)
        [Array]::Copy($wav, $start, $pcm, 0, $length)
        return ,$pcm
      }
    }
  }
  throw 'OneCore WAV has no PCM data'
}

function Limit-GuardianPauses([byte[]] $Pcm) {
  # Keep 100 ms at each end of low-energy intervals longer than 200 ms.
  # This preserves the spoken samples and keeps the agreement together across audio blocks.
  $samplesPerFrame = 320
  $frameBytes = $samplesPerFrame * 2
  $fullFrames = [Math]::Floor($Pcm.Length / $frameBytes)
  $quietThreshold = [Math]::Pow(0.003 * 32768, 2)
  $startQuiet = -1
  $writtenThrough = 0
  $output = [System.IO.MemoryStream]::new()
  try {
    for ($frame = 0; $frame -le $fullFrames; $frame++) {
      if ($frame -lt $fullFrames) {
        $sum = 0.0
        $squares = 0.0
        $frameOffset = $frame * $frameBytes
        for ($index = 0; $index -lt $samplesPerFrame; $index++) {
          $sample = [BitConverter]::ToInt16($Pcm, $frameOffset + $index * 2)
          $sum += $sample
          $squares += [double] $sample * $sample
        }
        $energy = ($squares / $samplesPerFrame) - [Math]::Pow($sum / $samplesPerFrame, 2)
        if ($energy -lt $quietThreshold) {
          if ($startQuiet -lt 0) { $startQuiet = $frame }
          continue
        }
      }
      if ($startQuiet -ge 0 -and $frame - $startQuiet -gt 10) {
        $cutFrom = ($startQuiet + 5) * $frameBytes
        $output.Write($Pcm, $writtenThrough, $cutFrom - $writtenThrough)
        $writtenThrough = ($frame - 5) * $frameBytes
      }
      $startQuiet = -1
    }
    $output.Write($Pcm, $writtenThrough, $Pcm.Length - $writtenThrough)
    return ,$output.ToArray()
  } finally { $output.Dispose() }
}

function Write-PcmWave([string] $Path, [byte[]] $Pcm) {
  $writer = [System.IO.BinaryWriter]::new([System.IO.File]::Create($Path))
  try {
    $writer.Write($ascii.GetBytes('RIFF'))
    $writer.Write([uint32] ($Pcm.Length + 36))
    $writer.Write($ascii.GetBytes('WAVEfmt '))
    $writer.Write([uint32]16)
    $writer.Write([uint16]1)
    $writer.Write([uint16]1)
    $writer.Write($sampleRate)
    $writer.Write([uint32] ($sampleRate * 2))
    $writer.Write([uint16]2)
    $writer.Write([uint16]16)
    $writer.Write($ascii.GetBytes('data'))
    $writer.Write([uint32] $Pcm.Length)
    $writer.Write($Pcm)
  } finally { $writer.Dispose() }
}

$directory = (New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName
$voices = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices
$guardian = $voices | Where-Object { $_.Language -eq 'zh-CN' -and $_.Id.EndsWith('\MSTTS_V110_zhCN_HuihuiM') }
$child = $voices | Where-Object { $_.Language -eq 'zh-CN' -and $_.Id.EndsWith('\MSTTS_V110_zhCN_KangkangM') }
if (!$guardian -or !$child) { throw 'Install the OneCore Mandarin Huihui and Kangkang voices for this fixture' }

# Both voices are synthesized adults. Their labels identify roles in the replay.
$clips = @(
  @{ File = 'guardian-1'; Voice = $guardian; Text = '明天我们坐在窗边，用纸和铅笔记录实验步骤。' }
  @{ File = 'guardian-2'; Voice = $guardian; Text = '这个星期我要准备学校的读书报告，先找一下资料。' }
  @{ File = 'guardian-3'; Voice = $guardian; Text = '我们先把客厅的窗户打开，然后一起收拾餐桌。' }
  @{ File = 'guardian-test-tight'; Voice = $guardian; Text = '小雨，做作业的时候不要玩手机，可以查资料。' }
  @{ File = 'guardian-library-return'; Voice = $guardian; Text = '小雨，以后你拿着借来的笔记本时，如果要放进柜子，就先放到桌上。' }
  @{ File = 'guardian-permission-today'; Voice = $guardian; Text = '你今天可以玩手机。' }
  @{ File = 'guardian-permission-independent'; Voice = $guardian; Text = '小雨，今天可以玩手机。' }
  @{ File = 'guardian-permission-report'; Voice = $guardian; Text = '小雨，今天老师说可以玩手机。' }
  @{ File = 'personal-assistant-address'; Voice = $guardian; Text = '小管家。以后如果我正准备出门去公司而且公司附近接下来一小时会下雨就提醒我拿雨伞' }
  @{ File = 'child-1'; Voice = $child; Text = '窗边的纸和铅笔已经准备好了。' }
  @{ File = 'child-2'; Voice = $child; Text = '我下午回来以后会整理书桌。' }
  @{ File = 'child-3'; Voice = $child; Text = '星期天我们一起去图书馆。' }
  @{ File = 'child-test'; Voice = $child; Text = '好，我知道了。' }
)
foreach ($clip in $clips) {
  $pcm = Get-VoicePcm $clip.Voice $clip.Text
  if ($clip.File -in @('guardian-test-tight', 'guardian-permission-independent', 'guardian-permission-report', 'guardian-library-return')) {
    $pcm = Limit-GuardianPauses $pcm
  }
  Write-PcmWave (Join-Path $directory ($clip.File + '.wav')) $pcm
}
Write-Output ('Generated ' + $clips.Count + ' synthetic WAVs in ' + $directory)
