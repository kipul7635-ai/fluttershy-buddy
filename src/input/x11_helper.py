# Linux (X11) input helper. Reads one command per line on stdin, injects the
# matching input with the XTest extension, and prints "ready" once it's set up.
#
#   m X Y            move the pointer to absolute screen position X,Y
#   b l|r d|u        left/right mouse button down/up
#   t BASE64         type UTF-8 text (any character, via keysym lookup / remap)
#   k enter|backspace|tab
#   K KEYSYM d|u     raw key press/release by X keysym number (decimal)
#   q                quit
#
# Needs only python3 and libX11/libXtst (both present on a normal desktop
# install, since Electron itself depends on them). Does NOT work on Wayland.
import sys, ctypes, ctypes.util, base64, time
from ctypes import c_int, c_uint, c_ulong, c_ubyte, c_char_p, c_void_p, POINTER, byref


def fail(msg):
    print('error: ' + msg, flush=True)
    sys.exit(1)


def load(name, fallback):
    return ctypes.CDLL(ctypes.util.find_library(name) or fallback)


try:
    x11 = load('X11', 'libX11.so.6')
    xtst = load('Xtst', 'libXtst.so.6')
except OSError as e:
    fail('could not load X11 libraries (%s)' % e)

x11.XOpenDisplay.argtypes = [c_char_p]
x11.XOpenDisplay.restype = c_void_p
x11.XFlush.argtypes = [c_void_p]
x11.XSync.argtypes = [c_void_p, c_int]
x11.XFree.argtypes = [c_void_p]
x11.XStringToKeysym.argtypes = [c_char_p]
x11.XStringToKeysym.restype = c_ulong
x11.XKeysymToKeycode.argtypes = [c_void_p, c_ulong]
x11.XKeysymToKeycode.restype = c_ubyte
x11.XkbKeycodeToKeysym.argtypes = [c_void_p, c_ubyte, c_uint, c_uint]
x11.XkbKeycodeToKeysym.restype = c_ulong
x11.XDisplayKeycodes.argtypes = [c_void_p, POINTER(c_int), POINTER(c_int)]
x11.XGetKeyboardMapping.argtypes = [c_void_p, c_ubyte, c_int, POINTER(c_int)]
x11.XGetKeyboardMapping.restype = POINTER(c_ulong)
x11.XChangeKeyboardMapping.argtypes = [c_void_p, c_int, c_int, POINTER(c_ulong), c_int]
xtst.XTestQueryExtension.argtypes = [c_void_p, POINTER(c_int), POINTER(c_int), POINTER(c_int), POINTER(c_int)]
xtst.XTestFakeMotionEvent.argtypes = [c_void_p, c_int, c_int, c_int, c_ulong]
xtst.XTestFakeButtonEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]
xtst.XTestFakeKeyEvent.argtypes = [c_void_p, c_uint, c_int, c_ulong]

d = x11.XOpenDisplay(None)
if not d:
    fail('could not open the X display (is DISPLAY set? Wayland-only session?)')
a, b, c, e = c_int(), c_int(), c_int(), c_int()
if not xtst.XTestQueryExtension(d, byref(a), byref(b), byref(c), byref(e)):
    fail('the X server has no XTest extension')

min_kc, max_kc = c_int(), c_int()
x11.XDisplayKeycodes(d, byref(min_kc), byref(max_kc))
SHIFT_KC = x11.XKeysymToKeycode(d, x11.XStringToKeysym(b'Shift_L'))
BUTTONS = {'l': 1, 'r': 3}
KEYS = {'enter': 0xff0d, 'backspace': 0xff08, 'tab': 0xff09}


def press(kc, down):
    xtst.XTestFakeKeyEvent(d, kc, 1 if down else 0, 0)


def spare_keycode():
    """A keycode that has no keysyms bound, usable for characters the current
    layout doesn't have (the same trick xdotool uses)."""
    count = max_kc.value - min_kc.value + 1
    per = c_int()
    mp = x11.XGetKeyboardMapping(d, min_kc.value, count, byref(per))
    spare = 0
    for i in range(count):
        if all(mp[i * per.value + j] == 0 for j in range(per.value)):
            spare = min_kc.value + i
    x11.XFree(mp)
    return spare


def keysym_for(ch):
    cp = ord(ch)
    if ch == '\n':
        return 0xff0d
    if ch == '\t':
        return 0xff09
    if cp < 0x20 or cp == 0x7f:
        return 0
    if cp <= 0x7e or 0xa0 <= cp <= 0xff:
        return cp  # Latin-1 keysyms equal their code point
    return 0x01000000 + cp  # Unicode keysym


def type_char(ch):
    ks = keysym_for(ch)
    if not ks:
        return
    kc = x11.XKeysymToKeycode(d, ks)
    shift = False
    remap = False
    if kc:
        if x11.XkbKeycodeToKeysym(d, kc, 0, 0) == ks:
            pass
        elif x11.XkbKeycodeToKeysym(d, kc, 0, 1) == ks:
            shift = True
        else:
            kc = 0  # only reachable on an AltGr level: bind it to a spare key instead
    if not kc:
        kc = spare_keycode()
        if not kc:
            return
        arr = (c_ulong * 1)(ks)
        x11.XChangeKeyboardMapping(d, kc, 1, arr, 1)
        x11.XSync(d, 0)
        time.sleep(0.015)  # let clients pick up the new mapping
        remap = True
    if shift:
        press(SHIFT_KC, True)
    press(kc, True)
    press(kc, False)
    if shift:
        press(SHIFT_KC, False)
    x11.XSync(d, 0)
    if remap:
        time.sleep(0.015)
        arr = (c_ulong * 1)(0)
        x11.XChangeKeyboardMapping(d, kc, 1, arr, 1)
        x11.XSync(d, 0)
    time.sleep(0.004)


print('ready', flush=True)
for line in sys.stdin:
    p = line.strip().split(' ')
    cmd = p[0]
    try:
        if cmd == 'm':
            xtst.XTestFakeMotionEvent(d, -1, int(p[1]), int(p[2]), 0)
            x11.XFlush(d)
        elif cmd == 'b':
            xtst.XTestFakeButtonEvent(d, BUTTONS[p[1]], 1 if p[2] == 'd' else 0, 0)
            x11.XFlush(d)
        elif cmd == 't':
            for ch in base64.b64decode(p[1]).decode('utf-8', 'replace'):
                type_char(ch)
            x11.XFlush(d)
        elif cmd == 'k':
            ks = KEYS.get(p[1])
            if ks:
                kc = x11.XKeysymToKeycode(d, ks)
                if kc:
                    press(kc, True)
                    press(kc, False)
                    x11.XFlush(d)
        elif cmd == 'K':
            kc = x11.XKeysymToKeycode(d, int(p[1]))
            if kc:
                press(kc, p[2] == 'd')
                x11.XFlush(d)
        elif cmd == 'q':
            break
    except Exception as ex:  # never die because of one bad line
        print('error: %s' % ex, file=sys.stderr, flush=True)
