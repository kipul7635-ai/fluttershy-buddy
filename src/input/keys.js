// Key names are DOM KeyboardEvent.code values ("KeyA", "Enter", "ArrowUp",
// "F5", ...), which is what the console's on-screen keyboard and its
// physical-keyboard capture both produce. Each maps to a Windows virtual-key
// code (vk, plus whether it needs the "extended key" flag) and an X11 keysym.
// Anything not in this table is ignored, so the console can't inject keys
// we haven't deliberately listed.

const KEYS = {};
const add = (code, vk, ks, ext = false) => { KEYS[code] = { vk, ks, ext }; };

for (let i = 0; i < 26; i++) add('Key' + String.fromCharCode(65 + i), 0x41 + i, 0x61 + i);
for (let i = 0; i <= 9; i++) add('Digit' + i, 0x30 + i, 0x30 + i);
for (let i = 1; i <= 12; i++) add('F' + i, 0x6f + i, 0xffbd + i);

add('Enter', 0x0d, 0xff0d);
add('Escape', 0x1b, 0xff1b);
add('Backspace', 0x08, 0xff08);
add('Tab', 0x09, 0xff09);
add('Space', 0x20, 0x20);
add('CapsLock', 0x14, 0xffe5);

add('ShiftLeft', 0xa0, 0xffe1);
add('ShiftRight', 0xa1, 0xffe2);
add('ControlLeft', 0xa2, 0xffe3);
add('ControlRight', 0xa3, 0xffe4, true);
add('AltLeft', 0xa4, 0xffe9);
add('AltRight', 0xa5, 0xffea, true);
add('MetaLeft', 0x5b, 0xffeb, true);   // Windows / Super key
add('MetaRight', 0x5c, 0xffec, true);

add('ArrowLeft', 0x25, 0xff51, true);
add('ArrowUp', 0x26, 0xff52, true);
add('ArrowRight', 0x27, 0xff53, true);
add('ArrowDown', 0x28, 0xff54, true);
add('Insert', 0x2d, 0xff63, true);
add('Delete', 0x2e, 0xffff, true);
add('Home', 0x24, 0xff50, true);
add('End', 0x23, 0xff57, true);
add('PageUp', 0x21, 0xff55, true);
add('PageDown', 0x22, 0xff56, true);

add('Minus', 0xbd, 0x2d);
add('Equal', 0xbb, 0x3d);
add('BracketLeft', 0xdb, 0x5b);
add('BracketRight', 0xdd, 0x5d);
add('Backslash', 0xdc, 0x5c);
add('Semicolon', 0xba, 0x3b);
add('Quote', 0xde, 0x27);
add('Backquote', 0xc0, 0x60);
add('Comma', 0xbc, 0x2c);
add('Period', 0xbe, 0x2e);
add('Slash', 0xbf, 0x2f);

// The only modifiers a "tap" may hold down around its key.
const MODIFIERS = ['ShiftLeft', 'ControlLeft', 'AltLeft', 'MetaLeft'];

module.exports = { KEYS, MODIFIERS };
