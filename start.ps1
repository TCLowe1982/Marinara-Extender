# Marinara Extender
# Copyright (C) 2026 TC Lowe
# Licensed under AGPL-3.0-only. See LICENSE.

# Marinara Extender - Startup Script
# Starts Ollama and the Memory Extender sidecar, then shows live progress
# until both services are ready.

$ErrorActionPreference = "SilentlyContinue"
$scriptDir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$sidecarDir = Join-Path $scriptDir "memory-extender"

# NAME THE WINDOWS (MarinaraExtender-n24d). This script opens TWO consoles -- this
# one and the sidecar worker below -- and neither used to say what it was. The
# watchdog inherited the host default ("Windows PowerShell") and the worker got
# renamed to "npm start" by npm. The Marinara Engine ALSO runs npm, so its window
# carried the identical label, and telling the two apart took a process-tree walk
# and a port-ownership lookup. A window that cannot say what it is is a window
# somebody eventually closes at the wrong moment.
try { $Host.UI.RawUI.WindowTitle = "Marinara Extender - console" } catch {}
$OLLAMA_URL   = "http://127.0.0.1:11434"
$SIDECAR_URL  = "http://127.0.0.1:3001"
$SIDECAR_PORT = 3001
$TIMEOUT_SEC  = 90
# Default local model — must match the sidecar default (llm-config.ts).
$MODEL        = "dolphin3:8b"
# Embedding model — powers semantic recall (recap activation, chunk-merge).
# Default-on in the sidecar; small (~275 MB) next to the chat model.
$EMBED_MODEL  = "nomic-embed-text"
$script:SidecarProc = $null
# How to launch the sidecar: "start" runs the built output (node dist); falls
# back to "run dev" (tsx) only if the build fails.
$script:RunCmd = "start"

# --- Crash post-mortem state (MarinaraExtender-073) ---------------------------
# The sidecar dies silently every 4-12h and leaves NOTHING behind: no npm error,
# no exit code, no Node fatal line, and -- the tell -- not even the worker
# PowerShell's own "Sidecar stopped." message, which it prints whenever the npm
# pipeline returns for any reason. Its absence across a 13MB log means the whole
# process tree is being terminated at once, so nothing INSIDE the tree can ever
# record why. Only this watchdog survives to look.
#
# So it samples the live process while it is healthy, and reads the corpse
# before Stop-Sidecar taskkills the evidence.
$script:LastNodePid = $null
$script:LastNodeWorkingSetMB = $null
$script:LastNodeSampleAt = $null
$script:SidecarStartedAt = $null

# 3lru: the memory curve. The sample is already taken every 5s by
# Measure-SidecarProcess; these govern how much of it reaches the log.
#
# MEM_LOG_INTERVAL 15 min -> ~96 lines/day, which the 15MB log will not notice.
# MEM_STEP_MB 150 is deliberately well above ordinary jitter: the resting state is
# 73-93 MB, so a 150 MB jump inside five seconds cannot be noise and is worth
# interrupting for. Tune it DOWN only after reading what it catches at 150 —
# starting sensitive would bury the real steps in chatter.
$MEM_LOG_INTERVAL = 15
$MEM_STEP_MB = 150
$script:LastMemLogAt = $null
# Same file the sidecar and watchdog already tee to, so the memory curve
# interleaves with what the sidecar was DOING — which is the whole point of
# logging the step: a jump is only diagnostic next to the line above it.
$script:MemLogPath = Join-Path $PSScriptRoot "memory-extender\logs\sidecar.log"

# Set by [D] detach, which leaves the server running on purpose. Every other way
# out of this script - [Q], Ctrl+C, closing the window - takes the sidecar with
# it, so "close everything for the night" is one action instead of two windows
# killed in a specific order.
$script:LeaveSidecarRunning = $false
$script:ShutdownDone = $false
# Opt-in auto-start: a launcher dropped in the user's Startup folder.
$startupDir    = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Startup"
$autostartFile = Join-Path $startupDir "Marinara Extender.cmd"
# First-run detection: show the full onboarding spiel (and auto-open the setup
# page) only the first time; quieter on every launch after. Marker lives with
# runtime state, and is the same file that gated the setup-page auto-open — so
# anyone who's already run once isn't re-onboarded.
$firstRunMarker = Join-Path $sidecarDir "logs\.setup-opened"
$firstRun       = -not (Test-Path $firstRunMarker)

# ── Helpers ───────────────────────────────────────────────────────────────────

function Test-Ollama {
    try { ((Invoke-WebRequest -Uri $OLLAMA_URL -TimeoutSec 2 -UseBasicParsing).StatusCode) -lt 300 }
    catch { $false }
}

# Bring-your-own-backend: read MARINARA_EXTENDER_LOCAL_URL from .env so the
# launcher can tell when the user runs a non-Ollama OpenAI server (KoboldCpp,
# LM Studio, llama.cpp) and skip the Ollama-specific setup entirely.
function Get-EnvLocalUrl {
    $envPath = Join-Path $sidecarDir ".env"
    if (-not (Test-Path $envPath)) { return "" }
    $m = Select-String -Path $envPath -Pattern '^\s*MARINARA_EXTENDER_LOCAL_URL\s*=(.*)$' | Select-Object -First 1
    if (-not $m) { return "" }
    return ($m.Matches[0].Groups[1].Value).Trim()
}

function Test-LocalBackend {
    # Reachable = any HTTP answer; OpenAI servers often 404 the base path but are up.
    try { $null = Invoke-WebRequest -Uri $localUrl -TimeoutSec 2 -UseBasicParsing; return $true }
    catch { return [bool]$_.Exception.Response }
}

function Get-OllamaExe {
    $exe = @(
        "$env:LOCALAPPDATA\Programs\Ollama\ollama.exe",
        "$env:PROGRAMFILES\Ollama\ollama.exe"
    ) | Where-Object { Test-Path $_ -ErrorAction SilentlyContinue } | Select-Object -First 1
    if (-not $exe) { $exe = "ollama" }
    return $exe
}

function Test-OllamaInstalled {
    # A concrete exe path resolved, or 'ollama' is on PATH.
    if ((Get-OllamaExe) -ne "ollama") { return $true }
    return [bool](Get-Command ollama -ErrorAction SilentlyContinue)
}

function Test-Model {
    param([string]$Name = $MODEL)
    try {
        $tags = Invoke-RestMethod -Uri "$OLLAMA_URL/api/tags" -TimeoutSec 5
        return (@($tags.models | Where-Object { $_.name -eq $Name -or $_.name -like "$Name*" }).Count -gt 0)
    } catch { return $false }
}

function Initialize-Model {
    param([string]$Name = $MODEL, [string]$Purpose = "It powers memory analysis and imports (a few GB download).")
    if (Test-Model $Name) {
        Write-Host "  [OK] Local model $Name is available" -ForegroundColor Green
        return
    }
    Write-Host ""
    Write-Host "  [!!] Local model '$Name' is not pulled yet." -ForegroundColor Yellow
    Write-Host "       $Purpose" -ForegroundColor DarkGray
    Write-Host -NoNewline "       Pull it now? [Y/n] " -ForegroundColor Cyan
    $k = [Console]::ReadKey($true)
    Write-Host $k.KeyChar
    if ($k.KeyChar -eq 'n' -or $k.KeyChar -eq 'N') {
        Write-Host "  Skipped. Pull it later with:  ollama pull $Name" -ForegroundColor DarkGray
        return
    }
    Write-Host "  [..] Pulling $Name (this can take a while)..." -ForegroundColor Yellow
    & (Get-OllamaExe) pull $Name
    if (Test-Model $Name) {
        Write-Host "  [OK] $Name pulled and ready" -ForegroundColor Green
    } else {
        Write-Host "  [!!] Pull did not complete. Retry later with:  ollama pull $Name" -ForegroundColor Red
    }
}

function Test-Sidecar {
    try { ((Invoke-WebRequest -Uri "$SIDECAR_URL/api/health" -TimeoutSec 6 -UseBasicParsing).StatusCode) -lt 300 }
    catch { $false }
}

# A server that started before the last build is still running the old code.
# Versions up to 1.2.0 never report startedAt, so its absence means the same.
function Test-SidecarStale {
    try {
        $h = Invoke-RestMethod -Uri "$SIDECAR_URL/api/health" -TimeoutSec 6
        return (-not $h.startedAt) -or ($h.stale -eq $true)
    } catch { return $false }
}

# The same sentence the setup page shows, so the two cannot disagree.
function Write-SidecarVersion {
    try { $h = Invoke-RestMethod -Uri "$SIDECAR_URL/api/health" -TimeoutSec 6 } catch { return }
    if (-not $h.versionText) { return }
    $color = if ($h.versionState -eq "update" -or $h.versionState -eq "restart") { "Yellow" } else { "Gray" }
    Write-Host "  $($h.versionText)" -ForegroundColor $color
}

function Start-Sidecar {
    # Port guard: if something already owns 3001, do NOT spawn a second npm
    # window. An unguarded launch races the running instance, loses the bind
    # with EADDRINUSE, and the cmd window snaps shut a beat later — which reads
    # as "the extender keeps closing" when two launchers (or two copies of this
    # script) are open at once. The running server is fine; just attach to it.
    $busy = Get-NetTCPConnection -LocalPort $SIDECAR_PORT -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($busy) {
        Write-Host "  [OK] Memory Extender already running on port $SIDECAR_PORT (PID $($busy.OwningProcess)) - using it." -ForegroundColor Green
        $script:SidecarProc = $null
        return
    }
    # Launch in its own window but tee every line to a persistent UTF-8 log,
    # so there's something to paste after the window is gone. stderr is merged
    # by cmd (not PowerShell) — PS 5.1 wraps native stderr in NativeCommandError
    # noise when it does the merge itself. The worker runs via -EncodedCommand
    # to sidestep nested-quoting breakage. $sidecarDir / $logPath / $RunCmd are
    # interpolated now; the backtick-escaped vars ($_, $log) run in the child.
    $logPath = Join-Path $sidecarDir "logs\sidecar.log"
    # The title is set TWICE on purpose (n24d). npm renames the console to
    # "npm start" when it launches the script, so a title set only up front is
    # clobbered a second later -- and "npm start" is exactly the label the Engine's
    # window also wears. Setting it again on the first line of output lands AFTER
    # npm's rename and sticks. The up-front set covers the seconds before then.
    $wTitle = "Marinara Extender - sidecar log"
    # 073: THE WORKER MUST EXIT WITH NPM'S CODE, not its own.
    #
    # Write-SidecarPostMortem reads $SidecarProc.ExitCode and its comment says that
    # number "discriminates the remaining candidates in a single number". It could
    # not. This worker ends with Write-Host, so PowerShell exited 0 on a successful
    # *print* no matter how node died — and 25 of 30 recorded deaths duly reported
    # exit 0, which reads as a clean shutdown and means nothing at all. The one
    # value that identifies the killer, npm's own exit code, was computed by the
    # pipeline and then discarded.
    #
    # So: capture $LASTEXITCODE the instant the pipeline ends (anything else run
    # first will overwrite it), log it in its own line, and exit WITH it. That makes
    # the existing post-mortem instrumentation report what it always claimed to.
    # 2026-08-25: -1 WAS AMBIGUOUS AND THAT COST US THE FIRST THREE REAL DEATHS.
    # The line above used to collapse "LASTEXITCODE was null" into -1. Three deaths
    # on 2026-08-25 (16:16:26, 16:25:27, 16:27:41) all reported
    # "exited with code -1 (0xFFFFFFFF)" and the value could not be read, because -1
    # is BOTH that sentinel AND what TerminateProcess/Process.Kill actually sets --
    # i.e. exactly the external-hard-kill candidate 073 is trying to confirm. The
    # 2026-08-24 fix replaced an uninformative 0 with an uninformative -1 for the
    # null case, and 073's "one more death will separate the candidates" did not pay
    # off. The line now says which of the two it is, in words.
    $worker = "`$ErrorActionPreference='SilentlyContinue'; Set-Location '$sidecarDir'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; try{`$Host.UI.RawUI.WindowTitle='$wTitle'}catch{}; `$log='$logPath'; if(-not (Test-Path (Split-Path `$log))){New-Item -ItemType Directory (Split-Path `$log)|Out-Null}; Add-Content -Path `$log -Value ('===== session start '+(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')+' =====') -Encoding UTF8; cmd /c 'npm.cmd $script:RunCmd 2>&1' | ForEach-Object { if(-not `$titled){ try{`$Host.UI.RawUI.WindowTitle='$wTitle'}catch{}; `$titled=`$true }; `$_; Add-Content -Path `$log -Value `$_ -Encoding UTF8 }; `$npmExit=`$LASTEXITCODE; `$npmNull=(`$null -eq `$npmExit); if(`$npmNull){`$npmExit=-1}; `$npmHex='0x{0:X8}' -f ([int64]`$npmExit -band 0xFFFFFFFFL); Add-Content -Path `$log -Value ('['+(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')+'] [worker] npm/node exited with code '+`$npmExit+' ('+`$npmHex+')'+(&{if(`$npmNull){' -- SENTINEL: LASTEXITCODE was NULL, no exit code was produced'}else{' -- REAL exit code from the pipeline'}})) -Encoding UTF8; Write-Host ''; Write-Host ('Sidecar stopped (exit '+`$npmExit+'). You can close this window. Log: memory-extender\logs\sidecar.log'); exit `$npmExit"
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($worker))
    $script:SidecarProc = Start-Process "powershell.exe" `
        -ArgumentList "-NoLogo","-ExecutionPolicy","Bypass","-EncodedCommand",$enc `
        -WorkingDirectory $sidecarDir `
        -WindowStyle Normal -PassThru
    $script:SidecarStartedAt = Get-Date
    $script:LastNodePid = $null
    $script:LastNodeWorkingSetMB = $null
    $script:LastNodeSampleAt = $null
}

function Update-SidecarBuild {
    # Build the compiled output when dist is missing or older than src.
    # Returns $true if a usable dist exists afterward.
    $dist = Join-Path $sidecarDir "dist\index.js"
    $srcDir = Join-Path $sidecarDir "src"
    $needBuild = $true
    if (Test-Path $dist) {
        $distTime = (Get-Item $dist).LastWriteTime
        $newest = Get-ChildItem $srcDir -Recurse -Filter *.ts -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($newest -and $newest.LastWriteTime -le $distTime) { $needBuild = $false }
    }
    if (-not $needBuild) {
        Write-Host "  [OK] Build up to date" -ForegroundColor Green
        return $true
    }
    Write-Host "  [..] Building Memory Extender..." -ForegroundColor Yellow
    Push-Location $sidecarDir
    & npm.cmd run build
    $code = $LASTEXITCODE
    Pop-Location
    if ($code -eq 0 -and (Test-Path $dist)) {
        Write-Host "  [OK] Build complete" -ForegroundColor Green
        return $true
    }
    Write-Host "  [!!] Build failed (see output above)." -ForegroundColor Red
    return $false
}

function Test-BaitRot {
    # BAIT ROT, HUNG ON A HOOK THAT ALREADY HAS AN AUDIENCE (Mari's ruling, 2026-08-06):
    # "don't schedule it standalone. a cron nobody reads is a prayer, same lexicon as
    # the backups." This runs where someone is already looking — every sidecar start,
    # in the console that gets read anyway. No new ritual, nothing new to forget.
    #
    # NON-BLOCKING BY DESIGN. Rot is a "rotate the bait soon" signal, not a reason to
    # refuse to start a memory sidecar. The blocking copy lives in the pre-push hook,
    # where refusing costs a re-run instead of costing someone their memory service.
    if (-not (Test-Path (Join-Path $sidecarDir "dist\scripts") ) -and -not (Test-Path (Join-Path $sidecarDir "scripts\bait-rot.mjs"))) { return }
    Push-Location $sidecarDir
    $out = & node.exe "scripts\bait-rot.mjs" 2>&1
    $code = $LASTEXITCODE
    Pop-Location
    if ($code -eq 0) {
        Write-Host "  [OK] Bait warrants intact, no contamination events" -ForegroundColor Green
        return
    }
    Write-Host "  [!!] BAIT ROT or CONTAMINATION detected" -ForegroundColor Red
    # Only the verdict lines. The full report names ledger indices, never phrases.
    $out | Select-String -Pattern "ROTTED|contamination event|corroborable" | ForEach-Object {
        Write-Host "       $_" -ForegroundColor Yellow
    }
    Write-Host "       Rotate: node scripts/bait-select.mjs --generate 200 --seed <new> --pick specific:2,vague:2 --write src/sentiment/bait.json" -ForegroundColor Yellow
}

function Measure-SidecarProcess {
    # Called on every healthy check. Records who is actually listening and how
    # much memory it holds, so the moment before a death is described rather
    # than guessed at. Cheap: two lookups every 5s. Never throws -- a diagnostic
    # that can take down the watchdog is worse than no diagnostic.
    #
    # 3lru: IT ALSO WRITES THE GROWTH CURVE NOW, because the sample was already
    # being taken every 5 seconds and thrown away unless the process died. Reading
    # memory only at death answered the wrong question -- median-at-death was 93 MB
    # and looked reassuring, but a process observed live sat at 839 MB after 49
    # minutes. Median-at-death measures HOW LONG PROCESSES LIVE, not how fast they
    # grow. So sample against UPTIME.
    #
    # Two writers, because they answer different questions:
    #   HEARTBEAT  every MEM_LOG_INTERVAL minutes -> the curve. Slow creep or flat?
    #   STEP       an increase of >= MEM_STEP_MB between two samples 5s apart ->
    #              names the OPERATION. A 500 MB jump inside five seconds is not a
    #              leak in steady state, it is one thing retaining one large object,
    #              and the timestamp is what lets it be matched against the log line
    #              for whatever ran then.
    # The step writer is the one that matters: a 73 MB floor against a 1.5 GB peak
    # is the shape of per-operation retention, not of gradual creep.
    try {
        $conn = Get-NetTCPConnection -LocalPort $SIDECAR_PORT -State Listen -ErrorAction SilentlyContinue |
                Select-Object -First 1
        if (-not $conn) { return }
        $p = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
        if (-not $p) { return }
        $prevMB  = $script:LastNodeWorkingSetMB
        $prevPid = $script:LastNodePid
        $script:LastNodePid = $p.Id
        $script:LastNodeWorkingSetMB = [math]::Round($p.WorkingSet64 / 1MB)
        $script:LastNodeSampleAt = Get-Date

        # Uptime is the x-axis. Prefer the process's own start time over
        # SidecarStartedAt: the launcher attaches to an ALREADY-RUNNING sidecar when
        # the port is busy (Start-Sidecar's port guard), and in that case
        # SidecarStartedAt is this watchdog's start, not the process's, which would
        # report a 20-hour-old process as newborn.
        $upMin = $null
        try { $upMin = [math]::Round(((Get-Date) - $p.StartTime).TotalMinutes, 1) } catch {}

        # STEP: a large jump between two samples five seconds apart. Logged
        # immediately, because the value of this line is its TIMESTAMP -- it is what
        # lets the jump be matched against whatever the sidecar logged doing at that
        # moment. A restart resets the baseline, so only compare within one pid.
        if ($null -ne $prevMB -and $prevPid -eq $p.Id) {
            $delta = $script:LastNodeWorkingSetMB - $prevMB
            if ($delta -ge $MEM_STEP_MB) {
                Add-Content -Path $script:MemLogPath -Encoding UTF8 -ErrorAction SilentlyContinue `
                    -Value ("[" + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + "] [mem:STEP] +" + $delta + " MB in one 5s sample -> " + $script:LastNodeWorkingSetMB + " MB (pid " + $p.Id + ", up " + $upMin + " min)")
            }
        }

        # HEARTBEAT: the curve. Rare enough not to bloat a log that is already 15MB
        # (one line every MEM_LOG_INTERVAL minutes is ~100/day).
        if ($null -eq $script:LastMemLogAt -or ((Get-Date) - $script:LastMemLogAt).TotalMinutes -ge $MEM_LOG_INTERVAL) {
            $script:LastMemLogAt = Get-Date
            Add-Content -Path $script:MemLogPath -Encoding UTF8 -ErrorAction SilentlyContinue `
                -Value ("[" + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + "] [mem] " + $script:LastNodeWorkingSetMB + " MB (pid " + $p.Id + ", up " + $upMin + " min)")
        }
    } catch {}
}

function Write-SidecarPostMortem {
    # Read the corpse BEFORE Stop-Sidecar taskkills it -- after that the exit
    # code is ours, not the crash's, and the evidence is gone.
    #
    # The one value that matters is the worker PowerShell's exit code, because
    # that process is INSIDE the tree that vanishes and yet is the only member
    # whose handle we still hold. It discriminates the remaining candidates in a
    # single number: 0xC0000005 access violation, 0xC000013A close/CTRL event
    # (something signalling the console), 1 for an ordinary npm failure, or a
    # kill-shaped code pointing at an external terminator.
    #
    # THAT WAS ONLY TRUE FROM 2026-08-24. Until then the worker ended on a
    # Write-Host, so PowerShell exited 0 whenever the *print* succeeded — however
    # node had died. 25 of the first 30 recorded deaths reported "EXIT CODE: 0",
    # which reads as a clean shutdown and carried no information whatsoever; the
    # number this comment describes was npm's, and the pipeline threw it away.
    # Start-Sidecar now captures $LASTEXITCODE and exits with it, so codes logged
    # after that date mean what is written above. ANYTHING EARLIER IN THE LOG DOES
    # NOT — do not read the historical zeroes as evidence of a graceful stop.
    param([string]$Reason)
    $lines = @()
    $lines += "[watchdog:postmortem] $Reason"
    try {
        if ($script:SidecarStartedAt) {
            $ageMin = [math]::Round(((Get-Date) - $script:SidecarStartedAt).TotalMinutes, 1)
            $lines += "[watchdog:postmortem]   uptime: $ageMin min (launched $($script:SidecarStartedAt.ToString('yyyy-MM-dd HH:mm:ss')))"
        }
        if ($script:SidecarProc) {
            $exited = $false
            try { $exited = $script:SidecarProc.HasExited } catch { $lines += "[watchdog:postmortem]   HasExited: unreadable ($($_.Exception.Message))" }
            $lines += "[watchdog:postmortem]   worker pid $($script:SidecarProc.Id) HasExited=$exited"
            if ($exited) {
                try {
                    $code = $script:SidecarProc.ExitCode
                    # Hex is the readable form for Windows status codes; decimal
                    # for the ordinary small ones. Print both, always.
                    #
                    # The L suffix is load-bearing: in PS 5.1 the literal
                    # 0xFFFFFFFF parses as Int32 -1, so the mask becomes a no-op
                    # and the cast then overflows on precisely the NEGATIVE codes
                    # this exists to decode (0xC0000005 access violation,
                    # 0xC000013A close event). Caught by testing it.
                    $hex = "0x{0:X8}" -f ([int64]$code -band 0xFFFFFFFFL)
                    $lines += "[watchdog:postmortem]   worker EXIT CODE: $code ($hex)"
                } catch {
                    $lines += "[watchdog:postmortem]   worker exit code unreadable: $($_.Exception.Message)"
                }
                try { $lines += "[watchdog:postmortem]   worker exited at: $($script:SidecarProc.ExitTime)" } catch {}
            } else {
                # Port gone but the worker is alive = node died under a surviving
                # shell. A completely different failure from the tree vanishing,
                # and worth telling apart on sight.
                $lines += "[watchdog:postmortem]   worker STILL ALIVE - node died beneath it, not a tree termination"
            }
        } else {
            $lines += "[watchdog:postmortem]   no worker handle (attached to a pre-existing server, or start.ps1 restarted)"
        }
        if ($script:LastNodePid) {
            $still = Get-Process -Id $script:LastNodePid -ErrorAction SilentlyContinue
            $agoSec = if ($script:LastNodeSampleAt) { [math]::Round(((Get-Date) - $script:LastNodeSampleAt).TotalSeconds) } else { "?" }
            $lines += "[watchdog:postmortem]   last healthy sample ${agoSec}s ago: node pid $($script:LastNodePid) at $($script:LastNodeWorkingSetMB) MB; that pid is now $(if ($still) { 'STILL PRESENT' } else { 'gone' })"
        }
        # A native fault or an external kill usually leaves a Windows record even
        # when the process itself writes nothing. Absence here is informative too.
        $ev = Get-WinEvent -FilterHashtable @{LogName='Application'; StartTime=(Get-Date).AddMinutes(-10)} -ErrorAction SilentlyContinue |
              Where-Object { $_.Message -match 'node\.exe|powershell\.exe' } | Select-Object -First 2
        if ($ev) {
            foreach ($e in $ev) { $lines += "[watchdog:postmortem]   Application log: $($e.TimeCreated) Id=$($e.Id) $($e.ProviderName)" }
        } else {
            $lines += "[watchdog:postmortem]   Application log: no node/powershell events in the last 10 min"
        }
    } catch {
        $lines += "[watchdog:postmortem]   (post-mortem itself failed: $($_.Exception.Message))"
    }
    $stamp = "[" + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + "] "
    foreach ($l in $lines) {
        Write-Host "  $l" -ForegroundColor DarkYellow
        Add-Content -Path $logPath -Value ($stamp + $l) -Encoding UTF8 -ErrorAction SilentlyContinue
    }
}

function Stop-Sidecar {
    # Kill the process tree we launched (cmd -> npm -> node), if we have it.
    if ($script:SidecarProc -and -not $script:SidecarProc.HasExited) {
        & cmd /c "taskkill /F /T /PID $($script:SidecarProc.Id) >nul 2>&1"
    }
    # Also kill whatever still holds the port (covers a server we didn't launch).
    try {
        Get-NetTCPConnection -LocalPort $SIDECAR_PORT -State Listen -ErrorAction SilentlyContinue |
            Select-Object -ExpandProperty OwningProcess -Unique |
            ForEach-Object { & cmd /c "taskkill /F /T /PID $_ >nul 2>&1" }
    } catch {}
    $script:SidecarProc = $null
}

function Restart-Sidecar {
    Write-Host "  [..] Stopping Memory Extender..." -ForegroundColor Yellow
    Stop-Sidecar
    Start-Sleep -Milliseconds 800
    # Rebuild so a restart picks up code changes (e.g. after a git pull).
    if (Update-SidecarBuild) { $script:RunCmd = "start" } else { $script:RunCmd = "run dev" }
    Write-Host "  [..] Starting Memory Extender..." -ForegroundColor Yellow
    Start-Sidecar
    Write-Host -NoNewline "  [..] Waiting for it to come back "
    $waited = 0
    while (-not (Test-Sidecar) -and $waited -lt 30) {
        Start-Sleep -Seconds 1
        $waited++
        Write-Host -NoNewline "."
    }
    Write-Host ""
    if (Test-Sidecar) {
        Write-Host "  [OK] Memory Extender restarted and healthy." -ForegroundColor Green
        Write-SidecarVersion
    } else {
        Write-Host "  [!!] Did not come back within 30s. Check the npm window for errors." -ForegroundColor Red
    }
}

function Get-Bar($current, $total, $width = 34) {
    $filled = [int]([Math]::Min([double]$current / $total, 1.0) * $width)
    $empty  = $width - $filled
    ("[" + ("#" * $filled) + ("-" * $empty) + "]")
}

$spinFrames = @("|", "/", "-", "\")

# ── Header ────────────────────────────────────────────────────────────────────

Clear-Host
Write-Host ""
Write-Host "  +------------------------------------------+" -ForegroundColor Cyan
Write-Host "  |      Marinara Extender -- Startup        |" -ForegroundColor Cyan
Write-Host "  +------------------------------------------+" -ForegroundColor Cyan
Write-Host ""

# ── Node.js preflight ─────────────────────────────────────────────────────────

$nodeOk = $false
try {
    $nodeVer = (& node --version) 2>$null
    if ($nodeVer -match '^v(\d+)\.') { if ([int]$Matches[1] -ge 20) { $nodeOk = $true } }
} catch {}
if (-not $nodeOk) {
    Write-Host "  [!!] Node.js 20 or newer is required and was not found on PATH." -ForegroundColor Red
    Write-Host "       Install it from https://nodejs.org/ then run this again." -ForegroundColor DarkGray
    Write-Host ""
    Write-Host -NoNewline "  Press any key to exit..." -ForegroundColor Cyan
    [Console]::ReadKey($true) | Out-Null
    exit 1
}

# ── Install deps if needed ────────────────────────────────────────────────────

# Also when package-lock.json changed since the last install (b3f2): copying a new
# release over an old one brings new requirements but keeps the old node_modules.
# The stamp lives inside node_modules so that deleting the folder clears it too.
# It is taken AFTER the install because npm may rewrite the lockfile.

$nodeModules = Join-Path $sidecarDir "node_modules"
$lockFile    = Join-Path $sidecarDir "package-lock.json"
$depsStamp   = Join-Path $nodeModules ".marinara-extender-lock"
$depsFirst   = -not (Test-Path $nodeModules)
$lockHash    = (Get-FileHash $lockFile -Algorithm SHA256).Hash
$stampHash   = if (Test-Path $depsStamp) { (Get-Content $depsStamp -TotalCount 1) } else { "" }
if ($depsFirst -or ($lockHash -ne $stampHash)) {
    if ($depsFirst) { Write-Host "  Installing dependencies (first run)..." -ForegroundColor Yellow }
    else { Write-Host "  [..] Checking dependencies..." -ForegroundColor Yellow }
    Push-Location $sidecarDir
    & npm.cmd install --silent --no-audit --no-fund
    $npmCode = $LASTEXITCODE
    Pop-Location
    if ($npmCode -eq 0) {
        Set-Content -Path $depsStamp -Value (Get-FileHash $lockFile -Algorithm SHA256).Hash -Encoding ASCII
        Write-Host "  [OK] Dependencies installed" -ForegroundColor Green
    } else {
        # No stamp, so the next launch tries again.
        Write-Host "  [!!] Could not install dependencies (npm exit code $npmCode). Are you online?" -ForegroundColor Yellow
        if (-not $depsFirst) { Write-Host "       Carrying on with the ones already installed." -ForegroundColor DarkGray }
    }
    Write-Host ""
}

# ── Build (run the compiled output, not the dev watcher) ──────────────────────

if (-not (Update-SidecarBuild)) {
    Write-Host "  Falling back to dev mode (tsx) for this run." -ForegroundColor DarkGray
    $script:RunCmd = "run dev"
}
Test-BaitRot
Write-Host ""

# ── Bring-your-own-backend (non-Ollama) detection ────────────────────────────

$localUrl   = Get-EnvLocalUrl
$byoBackend = ($localUrl -ne "") -and ($localUrl -notmatch ':11434')
if ($byoBackend) {
    Write-Host "  [i] Custom local backend configured ($localUrl) - skipping Ollama setup." -ForegroundColor Cyan
    Write-Host "      Make sure that server is running with a model loaded (and an" -ForegroundColor DarkGray
    Write-Host "      embedding model too, if you want semantic recall)." -ForegroundColor DarkGray
    Write-Host ""
}

# ── Check for Ollama update in progress ──────────────────────────────────────

$ollamaUpdate = Get-Process -Name "OllamaSetup" -ErrorAction SilentlyContinue
if ($ollamaUpdate) {
    Write-Host "  [..] Ollama is updating - waiting for it to finish..." -ForegroundColor Yellow
    $waited = 0
    while ((Get-Process -Name "OllamaSetup" -ErrorAction SilentlyContinue) -and $waited -lt 120) {
        Start-Sleep -Seconds 3
        $waited += 3
        Write-Host -NoNewline "`r  [..] Ollama updating... ${waited}s elapsed  "
    }
    Write-Host ""
    if ($waited -ge 120) {
        Write-Host "  [!!] Ollama update timed out. It may still be running." -ForegroundColor Yellow
    } else {
        Write-Host "  [OK] Ollama update finished" -ForegroundColor Green
        Start-Sleep -Seconds 2  # give it a moment to settle
    }
}

# ── Start Ollama ──────────────────────────────────────────────────────────────

if ($byoBackend) {
    # Custom backend — skip notice already printed; don't touch Ollama.
} elseif (Test-Ollama) {
    Write-Host "  [OK] Ollama is already running" -ForegroundColor Green
} elseif (-not (Test-OllamaInstalled)) {
    Write-Host "  [!!] Ollama is not installed." -ForegroundColor Yellow
    Write-Host "       It runs the local model that powers memory. Install it, then" -ForegroundColor DarkGray
    Write-Host "       run this launcher again:" -ForegroundColor DarkGray
    Write-Host "         https://ollama.com/download    (or:  winget install Ollama.Ollama)" -ForegroundColor Cyan
    Write-Host "       The sidecar still starts; local memory waits until Ollama is up." -ForegroundColor DarkGray
} else {
    Write-Host "  [..] Starting Ollama..." -ForegroundColor Yellow
    Start-Process (Get-OllamaExe) -WindowStyle Minimized
}

# ── Start Memory Extender ─────────────────────────────────────────────────────

if (Test-Sidecar) {
    Write-Host "  [OK] Memory Extender is already running" -ForegroundColor Green
} else {
    Write-Host "  [..] Starting Memory Extender..." -ForegroundColor Yellow
    Start-Sidecar
}

Write-Host ""

# ── Live status display ───────────────────────────────────────────────────────

$localLabel = if ($byoBackend) { "Local backend  " } else { "Ollama         " }
$statusRow = [Console]::CursorTop
Write-Host "  $localLabel[?] ..."
Write-Host "  Memory Extender [?] ..."
Write-Host ""
$barRow = [Console]::CursorTop
Write-Host "  $(Get-Bar 0 $TIMEOUT_SEC) 0s / ${TIMEOUT_SEC}s"
Write-Host ""

$startTime  = Get-Date
$ollamaOk   = $false
$sidecarOk  = $false
$frameIndex = 0

while ($true) {
    $elapsed = [int]((Get-Date) - $startTime).TotalSeconds
    $spin    = $spinFrames[$frameIndex % $spinFrames.Count]
    $frameIndex++

    if (-not $ollamaOk)  { $ollamaOk  = if ($byoBackend) { Test-LocalBackend } else { Test-Ollama } }
    if (-not $sidecarOk) { $sidecarOk = Test-Sidecar }

    # Local-backend line (Ollama, or a custom OpenAI server)
    [Console]::SetCursorPosition(0, $statusRow)
    if ($ollamaOk) {
        Write-Host "  $localLabel[OK] Ready        " -ForegroundColor Green
    } else {
        Write-Host "  $localLabel[$spin]  Starting... " -ForegroundColor Yellow
    }

    # Sidecar line
    [Console]::SetCursorPosition(0, $statusRow + 1)
    if ($sidecarOk) {
        Write-Host "  Memory Extender [OK] Ready        " -ForegroundColor Green
    } else {
        Write-Host "  Memory Extender [$spin]  Starting... " -ForegroundColor Yellow
    }

    # Progress bar
    [Console]::SetCursorPosition(0, $barRow)
    Write-Host "  $(Get-Bar $elapsed $TIMEOUT_SEC) ${elapsed}s / ${TIMEOUT_SEC}s  " -ForegroundColor DarkGray

    if ($ollamaOk -and $sidecarOk) {
        [Console]::SetCursorPosition(0, $barRow + 2)
        Write-Host "  [OK] All services ready -- open Marinara in your browser." -ForegroundColor Green
        Write-Host ""
        break
    }

    if ($elapsed -ge $TIMEOUT_SEC) {
        [Console]::SetCursorPosition(0, $barRow + 2)
        if (-not $ollamaOk) {
            if ($byoBackend) { Write-Host "  [!!] Custom backend at $localUrl did not respond." -ForegroundColor Red }
            else { Write-Host "  [!!] Ollama did not respond. Is it installed?" -ForegroundColor Red }
        }
        if (-not $sidecarOk) { Write-Host "  [!!] Memory Extender did not start. Check the npm window for errors." -ForegroundColor Red }
        Write-Host ""
        break
    }

    Start-Sleep -Milliseconds 300
}

# An older launcher window's watchdog can restart the old version while an update
# is still installing, and everything above then settles for it (1zua). The old
# code looks healthy but captures nothing.
if ($sidecarOk -and (Test-SidecarStale)) {
    Write-Host "  [!!] The running server is from before the last update - restarting it." -ForegroundColor Yellow
    Restart-Sidecar
    Write-Host ""
}

# ── Ensure the local models are pulled ────────────────────────────────────────

if ($ollamaOk -and -not $byoBackend) {
    Initialize-Model
    Initialize-Model $EMBED_MODEL "It powers semantic recall - recaps and chunk-merge (small, ~275 MB)."
    Write-Host ""
}

# ── Setup page ──────────────────────────────────────────────────────────────
# Nothing is installed inside Marinara. The page shows whether the sidecar can see
# Marinara and the model, so open it on the first run and mention it afterwards.

if ($sidecarOk) {
    Write-SidecarVersion
    $setupUrl = "$SIDECAR_URL/setup"
    if ($firstRun) {
        Write-Host "  Setup: the setup page is opening now:  $setupUrl" -ForegroundColor Cyan
        Write-Host "    Start Marinara and the page will show when it is connected." -ForegroundColor Gray
        Write-Host "    There is nothing to install inside Marinara." -ForegroundColor Gray
        try {
            $markerDir = Split-Path $firstRunMarker
            if (-not (Test-Path $markerDir)) { New-Item -ItemType Directory -Path $markerDir -Force | Out-Null }
            Start-Process $setupUrl
            Set-Content -Path $firstRunMarker -Value (Get-Date -Format o) -Encoding UTF8
        } catch {}
    } else {
        Write-Host "  Setup:     connection status and model settings at  $setupUrl" -ForegroundColor DarkGray
    }
    Write-Host "  Memories:  browse and edit them at  $SIDECAR_URL/memory  (or press M below)" -ForegroundColor DarkGray
    Write-Host ""
}

# ── Command console ─────────────────────────────────────────────────────────

$autoState = if (Test-Path $autostartFile) { "ON" } else { "off" }
$logPath = Join-Path $sidecarDir "logs\sidecar.log"
Write-Host "  Commands:  [M] Memories   [R] Restart   [L] View log   [A] Auto-start ($autoState)" -ForegroundColor Cyan
Write-Host "             [Q] Quit - stops the Memory Extender too   [D] Detach - leave it running" -ForegroundColor Cyan
Write-Host ""
if ($firstRun) {
    Write-Host "  A watchdog re-launches the server within ~15s if it dies, so a crash no" -ForegroundColor DarkGray
    Write-Host "  longer means hours of stale memory. Leave this window open." -ForegroundColor DarkGray
} else {
    Write-Host "  Leave this window open (watchdog keeps the server alive)." -ForegroundColor DarkGray
}
Write-Host ""

# Non-blocking console + sidecar watchdog. The blocking ReadKey this replaced
# meant start.ps1 fired the server once and then slept forever on input — if the
# server died nothing noticed and the engine served a frozen lorebook for hours
# (the blind-crash bug).
#
# LIVENESS = THE PORT, NOT THE HTTP PROBE. The first cut used a 6s /api/health
# timeout as the death signal, but the sidecar runs the local model for
# tier-2/3 analysis WHILE the chat is generating, so a heavy turn makes the box
# compute-bound and the probe slow — and the watchdog was executing healthy-but-
# busy servers (~1 false restart/hour). A bound port is proof the process is
# alive; we only relaunch when 3001 has NO listener (the process is genuinely
# gone). A separate, deliberately patient guard covers the rare wedge (port
# bound but the server hung): only a long unbroken streak of failed probes —
# never a brief slow patch — counts as wedged.
$watchInterval = [TimeSpan]::FromSeconds(5)
$lastCheck = Get-Date
$portDown = 0      # consecutive checks with no listener on 3001 -> true death
$healthDown = 0    # consecutive failed probes while the port IS bound -> wedge

# ── Shutdown ──────────────────────────────────────────────────────────────────
# Quitting the watchdog used to leave the sidecar running, which meant closing
# down for the night was two windows killed in the RIGHT ORDER: watchdog first,
# then the server. Do it the other way and the watchdog dutifully resurrects the
# thing you were trying to stop. Correct behaviour, wrong ergonomics.
#
# Now every exit path takes the sidecar with it unless [D] detach asked
# otherwise. Guarded by a flag because the Ctrl+C and engine-exit handlers can
# both fire alongside a normal [Q], and Stop-Sidecar taskkills whatever holds
# the port - running it twice would kill a server someone had already restarted.

function Stop-Everything {
    if ($script:ShutdownDone) { return }
    $script:ShutdownDone = $true
    if ($script:LeaveSidecarRunning) {
        Write-Host ""
        Write-Host "  [OK] Watchdog closed. Memory Extender is STILL RUNNING on port $SIDECAR_PORT." -ForegroundColor Yellow
        Write-Host "       Run this launcher again to re-attach, or press Q in it to stop everything." -ForegroundColor DarkGray
        return
    }
    Write-Host ""
    Write-Host "  [..] Stopping Memory Extender..." -ForegroundColor Yellow
    Stop-Sidecar
    # Confirm rather than assume: Stop-Sidecar is best-effort, and "I pressed Q
    # and it stayed up" is exactly the complaint this is meant to end.
    $stillUp = $false
    for ($i = 0; $i -lt 10; $i++) {
        Start-Sleep -Milliseconds 200
        $stillUp = [bool](Get-NetTCPConnection -LocalPort $SIDECAR_PORT -State Listen -ErrorAction SilentlyContinue)
        if (-not $stillUp) { break }
    }
    if ($stillUp) {
        Write-Host "  [!!] Something is STILL listening on port $SIDECAR_PORT." -ForegroundColor Red
        Write-Host "       Another launcher or a manually started server may own it." -ForegroundColor DarkGray
    } else {
        Write-Host "  [OK] Memory Extender stopped. Ollama was left running (other apps may use it)." -ForegroundColor Green
    }
}

function Write-Prompt { Write-Host -NoNewline "  extender> " -ForegroundColor Cyan }
Write-Prompt

# try/finally so Ctrl+C and any unhandled error shut the sidecar down too,
# not just [Q]. A hard window kill (taskkill /F) notifies nothing by design and
# is the one case that still leaves the server up.
try {

while ($true) {
    if ([Console]::KeyAvailable) {
        $key = [Console]::ReadKey($true)
        $cmd = $key.KeyChar.ToString().ToLower()
        Write-Host $cmd
        if ($cmd -eq 'q') {
            break
        } elseif ($cmd -eq 'd') {
            # Detach: what Q used to do. Kept as its own key rather than dropped,
            # because leaving the server up while closing the console is a real
            # workflow - it just isn't what "quit" means when you are shutting
            # down for the night.
            $script:LeaveSidecarRunning = $true
            break
        } elseif ($cmd -eq 'm') {
            # Interim access point (c2wd). The memory browser had no entry point
            # anywhere - you had to know the URL. This console is already open
            # whenever the sidecar is, so it is the cheapest reliable door, and it
            # keeps working when no capability package is installed.
            $memUrl = "$SIDECAR_URL/memory"
            Write-Host "  Opening $memUrl ..." -ForegroundColor DarkGray
            try { Start-Process $memUrl } catch {
                Write-Host "  [!!] Could not open a browser. Go to $memUrl manually." -ForegroundColor Yellow
            }
        } elseif ($cmd -eq 'r') {
            Restart-Sidecar
            $lastCheck = Get-Date; $portDown = 0; $healthDown = 0
        } elseif ($cmd -eq 'l') {
            if (Test-Path $logPath) {
                Write-Host "  Last 30 lines of $logPath :" -ForegroundColor DarkGray
                Get-Content $logPath -Tail 30 | ForEach-Object { Write-Host "    $_" }
                Write-Host "  Opening full log in Notepad (close it when done)..." -ForegroundColor DarkGray
                Start-Process notepad.exe $logPath
            } else {
                Write-Host "  No log yet at $logPath - it appears once the server has started." -ForegroundColor Yellow
            }
        } elseif ($cmd -eq 'a') {
            if (Test-Path $autostartFile) {
                Remove-Item $autostartFile -Force -ErrorAction SilentlyContinue
                Write-Host "  [OK] Auto-start on login DISABLED." -ForegroundColor Green
            } else {
                try {
                    if (-not (Test-Path $startupDir)) { New-Item -ItemType Directory -Force -Path $startupDir | Out-Null }
                    $launcher = "@echo off`r`nstart `"`" /min powershell -ExecutionPolicy Bypass -NoExit -File `"$(Join-Path $scriptDir 'start.ps1')`""
                    Set-Content -Path $autostartFile -Value $launcher -Encoding ASCII
                    Write-Host "  [OK] Auto-start on login ENABLED (launches minimized). Press A again to disable." -ForegroundColor Green
                } catch {
                    Write-Host "  [!!] Could not write the startup launcher: $_" -ForegroundColor Red
                }
            }
        } else {
            Write-Host "  Unknown command. [M] memories  [R] restart  [L] view log  [A] auto-start  [Q] quit (stops server)  [D] detach." -ForegroundColor DarkGray
        }
        Write-Prompt
    }

    if (((Get-Date) - $lastCheck) -ge $watchInterval) {
        $lastCheck = Get-Date
        $portUp = [bool](Get-NetTCPConnection -LocalPort $SIDECAR_PORT -State Listen -ErrorAction SilentlyContinue)

        $dead = $false; $why = ""
        if (-not $portUp) {
            # Nothing is listening — the process is genuinely gone. Two checks
            # (~10s) to ride out the instant between a deliberate restart and the
            # new bind, then relaunch.
            $portDown++; $healthDown = 0
            if ($portDown -ge 2) { $dead = $true; $why = "process gone (no listener on port $SIDECAR_PORT)" }
        } else {
            # Port is bound = process alive. A slow probe here just means busy
            # (local model + chat generation contending), NOT dead — do not kill.
            # Only a long unbroken failure streak means a wedged server: 12 checks
            # at a 6s timeout is ~75s+ of continuous unresponsiveness, far beyond
            # any normal heavy turn.
            $portDown = 0
            Measure-SidecarProcess   # 073: describe the last healthy moment, not just the corpse
            if (Test-Sidecar) { $healthDown = 0 }
            else { $healthDown++; if ($healthDown -ge 12) { $dead = $true; $why = "wedged (port bound but /api/health failed $healthDown times)" } }
        }

        if ($dead) {
            $portDown = 0; $healthDown = 0
            Write-Host ""
            Write-Host "  [watchdog] Memory Extender down - $why - relaunching..." -ForegroundColor Red
            Add-Content -Path $logPath -Value ("[" + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + "] [watchdog] $why - relaunching") -Encoding UTF8 -ErrorAction SilentlyContinue
            Write-SidecarPostMortem -Reason $why   # 073: MUST precede Stop-Sidecar, which overwrites the exit code
            Stop-Sidecar          # frees the port whether the process died or just wedged
            Start-Sleep -Milliseconds 500
            Start-Sidecar
            $w = 0
            while (-not (Test-Sidecar) -and $w -lt 30) { Start-Sleep -Milliseconds 500; $w++ }
            if (Test-Sidecar) {
                Write-Host "  [watchdog] back up." -ForegroundColor Green
                Add-Content -Path $logPath -Value ("[" + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + "] [watchdog] sidecar back up") -Encoding UTF8 -ErrorAction SilentlyContinue
            } else {
                Write-Host "  [watchdog] still down - check the sidecar window for errors." -ForegroundColor Yellow
            }
            $lastCheck = Get-Date
            Write-Prompt
        }
    }

    Start-Sleep -Milliseconds 200
}

} finally {
    Stop-Everything
}
