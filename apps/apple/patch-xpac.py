#!/usr/bin/env python3
"""Rewrites XPACI/XPACD (strip pointer-auth bits) as NOP in the simulator slice of libghostty-vt.

x86sim's arm64 translator aborts on these instructions ("unimplemented instruction
dac143fe"); libghostty-vt (Zig) emits them to clean return addresses. The simulator
runs without pointer authentication, so they are no-ops there. Only for lib/ios-sim,
only for runs under x86sim; device and macOS slices stay untouched.

  ./patch-xpac.py            patch lib/ios-sim/libghostty-vt.a in place (keeps .orig)
"""
import shutil, struct, sys, os

path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib/ios-sim/libghostty-vt.a")
orig = path + ".orig"
if not os.path.exists(orig):
    shutil.copy(path, orig)
d = bytearray(open(orig, "rb").read())
n = 0
for i in range(0, len(d) - 3, 4):
    w = struct.unpack_from("<I", d, i)[0]
    if (w & 0xFFFFFFE0) in (0xDAC143E0, 0xDAC147E0):  # XPACI Xd / XPACD Xd
        struct.pack_into("<I", d, i, 0xD503201F)  # NOP
        n += 1
open(path, "wb").write(d)
print(f"patched {n} instructions in {path}")
