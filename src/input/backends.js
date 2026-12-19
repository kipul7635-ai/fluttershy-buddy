// Input-injection backends. Each one is a small helper process that reads the
// same one-command-per-line protocol on stdin:
//
//   m X Y | b l|r d|u | t BASE64 | k enter|backspace|tab | K <key> d|u | q
//   (K = raw key down/up: Windows gets "vk d|u ext", X11 gets "keysym d|u")
//
//  - Windows: a hidden PowerShell that P/Invokes user32 (no build tools or
//    native npm modules needed).
//  - Linux:   python3 + ctypes talking to X11/XTest (src/input/x11_helper.py).
//    X11 only; Wayland deliberately blocks this kind of input.
//
// Nothing is started until interaction is switched on (F8).

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { KEYS } = require('./keys');

const WIN_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Inp {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }
  public static void TypeText(string s) {
    foreach (char c in s) {
      INPUT[] pair = new INPUT[2];
      pair[0].type = 1; pair[0].u.ki.wScan = c; pair[0].u.ki.dwFlags = 0x0004;
      pair[1].type = 1; pair[1].u.ki.wScan = c; pair[1].u.ki.dwFlags = 0x0004 | 0x0002;
      SendInput(2, pair, Marshal.SizeOf(typeof(INPUT)));
      System.Threading.Thread.Sleep(4);
    }
  }
}
'@
[void][Inp]::SetProcessDPIAware()
$vk = @{ enter = 13; backspace = 8; tab = 9 }
[Console]::Out.WriteLine('ready'); [Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $p = $line.Split(' ')
  try {
    switch ($p[0]) {
      'm' { [void][Inp]::SetCursorPos([int]$p[1], [int]$p[2]) }
      'b' {
        if ($p[1] -eq 'l') { $f = 2 } else { $f = 8 }
        if ($p[2] -eq 'u') { $f = $f * 2 }
        [Inp]::mouse_event([uint32]$f, 0, 0, 0, [UIntPtr]::Zero)
      }
      't' { [Inp]::TypeText([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($p[1]))) }
      'k' {
        $code = [byte]$vk[$p[1]]
        [Inp]::keybd_event($code, 0, 0, [UIntPtr]::Zero)
        [Inp]::keybd_event($code, 0, 2, [UIntPtr]::Zero)
      }
      'K' {
        $vkc = [int]$p[1]
        $kf = 0
        if ($p[2] -eq 'u') { $kf = 2 }
        if ($p[3] -eq '1') { $kf = $kf -bor 1 }
        $scan = [Inp]::MapVirtualKey([uint32]$vkc, 0)
        [Inp]::keybd_event([byte]$vkc, [byte]$scan, [uint32]$kf, [UIntPtr]::Zero)
      }
      'q' { exit }
    }
  } catch { [Console]::Error.WriteLine($_.Exception.Message) }
}
`;

class HelperBackend {
  constructor(command, args, env, platform) {
    this.platform = platform;
    this.command = command;
    this.args = args;
    this.env = env;
    this.proc = null;
    this.onExit = null; // set by the controller: called if the helper dies by itself
  }

  start(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) { this._kill(); reject(err); } else resolve();
      };
      const timer = setTimeout(() => finish(new Error('The input helper took too long to start.')), timeoutMs);

      let proc;
      try {
        proc = spawn(this.command, this.args, { env: this.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) { finish(e); return; }
      this.proc = proc;
      proc.stdin.on('error', () => {}); // a dead helper must never crash the app

      let out = '';
      proc.stdout.on('data', (chunk) => {
        out += chunk.toString();
        if (/^ready\s*$/m.test(out)) finish(null);
        const err = out.match(/^error: (.*)$/m);
        if (err) finish(new Error(err[1]));
      });
      let errText = '';
      proc.stderr.on('data', (chunk) => { errText += chunk.toString(); });
      proc.on('error', (e) => finish(e.code === 'ENOENT' ? new Error(`${this.command} was not found.`) : e));
      proc.on('exit', (code) => {
        const wasRunning = this.proc === proc;
        if (wasRunning) this.proc = null;
        if (!settled) finish(new Error((errText.trim() || `The input helper exited (code ${code}).`).slice(0, 200)));
        else if (wasRunning && this.onExit) this.onExit(errText.trim() || `helper exited (code ${code})`);
      });
    });
  }

  _kill() {
    const proc = this.proc;
    this.proc = null;
    if (proc) { try { proc.kill(); } catch (e) {} }
  }

  _send(line) {
    if (this.proc && this.proc.stdin.writable) this.proc.stdin.write(line + '\n');
  }

  stop() {
    const proc = this.proc;
    this.onExit = null;
    if (!proc) return;
    this._send('q');
    this.proc = null;
    setTimeout(() => { try { proc.kill(); } catch (e) {} }, 500);
  }

  move(x, y) { this._send(`m ${Math.round(x)} ${Math.round(y)}`); }
  button(name, down) { this._send(`b ${name === 'left' ? 'l' : 'r'} ${down ? 'd' : 'u'}`); }
  type(text) { this._send('t ' + Buffer.from(String(text), 'utf8').toString('base64')); }
  key(name) { this._send('k ' + name); }

  // Raw key down/up by DOM key code (see keys.js). Unknown codes are dropped.
  keyEvent(code, down) {
    const k = Object.prototype.hasOwnProperty.call(KEYS, code) ? KEYS[code] : null;
    if (!k) return;
    if (this.platform === 'win32') this._send(`K ${k.vk} ${down ? 'd' : 'u'} ${k.ext ? 1 : 0}`);
    else this._send(`K ${k.ks} ${down ? 'd' : 'u'}`);
  }
}

function createBackend(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const encoded = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64');
    return new HelperBackend('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], env, 'win32');
  }
  const script = fs.readFileSync(path.join(__dirname, 'x11_helper.py'), 'utf8');
  return new HelperBackend('python3', ['-u', '-c', script], env, 'linux');
}

// Can this machine do remote input at all? (Checked at startup, so the
// console can say why it's greyed out before anyone presses F8.)
async function checkSupport(platform = process.platform, env = process.env) {
  if (platform === 'win32') return { ok: true };
  if (platform === 'linux') {
    const session = String(env.XDG_SESSION_TYPE || '').toLowerCase();
    if (session === 'wayland' || (env.WAYLAND_DISPLAY && session !== 'x11')) {
      return {
        ok: false,
        reason: 'This Linux session uses Wayland, which blocks remote mouse and keyboard input. Use an X11/Xorg session if your system still offers one.',
      };
    }
    if (!env.DISPLAY) return { ok: false, reason: 'No X11 display was found.' };
    const hasPython = await new Promise((resolve) => execFile('python3', ['--version'], (err) => resolve(!err)));
    if (!hasPython) return { ok: false, reason: 'python3 is not installed (sudo apt install python3).' };
    return { ok: true };
  }
  return { ok: false, reason: 'Remote input is not supported on this operating system.' };
}

module.exports = { createBackend, checkSupport, HelperBackend, WIN_SCRIPT };
