# Generate synthetic SAPI Huihui and Zira inputs for the real-Whisper room smoke.
[CmdletBinding()]
param(
  [string] $OutputDirectory = (Join-Path $PSScriptRoot '../../../.tmp-dsh/spoken-recall')
)

$ErrorActionPreference = 'Stop'
$directory = (New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName
$ascii = [System.Text.Encoding]::ASCII
$sampleRate = 16000
$voice = New-Object -ComObject SAPI.SpVoice
$voices = @{}
foreach ($name in @('Huihui', 'Zira')) {
  $matches = @($voice.GetVoices() | Where-Object { $_.GetDescription().Contains($name) })
  if ($matches.Count -ne 1) { throw "Expected one installed SAPI voice named $name" }
  $voices[$name] = $matches[0]
}

function Read-SyntheticPcm([string] $Speaker, [string] $Text, [int] $Rate) {
  $temporary = [System.IO.Path]::GetTempFileName()
  $stream = New-Object -ComObject SAPI.SpFileStream
  try {
    $voice.Voice = $voices[$Speaker]
    $voice.Rate = $Rate
    # SAPI SpeechAudioFormat type 18 is 16 kHz, mono, 16-bit PCM.
    $stream.Format.Type = 18
    $stream.Open($temporary, 3)
    try {
      $voice.AudioOutputStream = $stream
      [void] $voice.Speak($Text)
    } finally { $stream.Close() }
    $wave = [System.IO.File]::ReadAllBytes($temporary)
  } finally { Remove-Item -LiteralPath $temporary -Force }

  for ($chunk = 12; $chunk + 8 -le $wave.Length;) {
    $length = [BitConverter]::ToUInt32($wave, $chunk + 4)
    $start = $chunk + 8
    if ($start + $length -gt $wave.Length) { break }
    if ($ascii.GetString($wave, $chunk, 4) -eq 'data' -and $length % 2 -eq 0) {
      $pcm = [byte[]]::new($length)
      [Array]::Copy($wave, $start, $pcm, 0, $length)
      return ,$pcm
    }
    $chunk = $start + $length + ($length % 2)
  }
  throw 'SAPI did not produce a complete PCM stream'
}

function Get-TrimmedPcm([byte[]] $Pcm) {
  $first = -1
  $last = -1
  for ($index = 0; $index -lt $Pcm.Length; $index += 2) {
    if ([Math]::Abs([int] [BitConverter]::ToInt16($Pcm, $index)) -le 160) { continue }
    if ($first -lt 0) { $first = $index }
    $last = $index
  }
  if ($first -lt 0) { throw 'SAPI returned a silent clip' }
  $start = [Math]::Max(0, $first - 1600)
  $end = [Math]::Min($Pcm.Length, $last + 1600)
  $result = [byte[]]::new($end - $start)
  [Array]::Copy($Pcm, $start, $result, 0, $result.Length)
  return ,$result
}

function Write-PcmWave([string] $Name, [byte[]] $Pcm) {
  $writer = [System.IO.BinaryWriter]::new([System.IO.File]::Create((Join-Path $directory ($Name + '.wav'))))
  try {
    $writer.Write($ascii.GetBytes('RIFF'))
    $writer.Write([uint32] ($Pcm.Length + 36))
    $writer.Write($ascii.GetBytes('WAVEfmt '))
    $writer.Write([uint32] 16)
    $writer.Write([uint16] 1)
    $writer.Write([uint16] 1)
    $writer.Write([uint32] $sampleRate)
    $writer.Write([uint32] ($sampleRate * 2))
    $writer.Write([uint16] 2)
    $writer.Write([uint16] 16)
    $writer.Write($ascii.GetBytes('data'))
    $writer.Write([uint32] $Pcm.Length)
    $writer.Write($Pcm)
  } finally { $writer.Dispose() }
}

Write-PcmWave 'huihui-enrollment-notebook' (Read-SyntheticPcm 'Huihui' '这个星期我要准备学校的读书报告，先找一下资料。' 0)
Write-PcmWave 'huihui-enrollment-desk' (Read-SyntheticPcm 'Huihui' '明天我们坐在窗边，用纸和铅笔记录实验步骤。' 0)

$wake = Get-TrimmedPcm (Read-SyntheticPcm 'Huihui' '凯罗斯' 1)
foreach ($sample in @(
    @{ Name = 'recall-huihui-zh-lamp-gap-400-6s'; Text = '帮我查一下关于台灯的记忆。' },
    @{ Name = 'notice-huihui-pause-6s'; Text = '暂停我的主动提醒。' },
    @{ Name = 'notice-huihui-resume-6s'; Text = '恢复我的主动提醒。' }
)) {
  $command = Get-TrimmedPcm (Read-SyntheticPcm 'Huihui' $sample.Text 1)
  $pcm = [byte[]]::new(6 * $sampleRate * 2)
  # Start with 200 ms of quiet and separate the wake address from the command by 400 ms.
  $wakeOffset = 6400
  $commandOffset = $wakeOffset + $wake.Length + 12800
  if ($commandOffset + $command.Length -gt $pcm.Length) { throw 'The spoken request exceeds six seconds' }
  [Array]::Copy($wake, 0, $pcm, $wakeOffset, $wake.Length)
  [Array]::Copy($command, 0, $pcm, $commandOffset, $command.Length)
  Write-PcmWave $sample.Name $pcm
}

$otherVoice = Read-SyntheticPcm 'Zira' 'Kairos, please look up my memory about the desk lamp.' 0
Write-PcmWave 'recall-zira-distinct-voice-6s' $otherVoice
Write-Output ('Generated spoken recall and reminder fixtures in ' + $directory)
