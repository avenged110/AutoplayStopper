# manual_test.py
# Copyright © 2026 avenged110.
# SPDX-License-Identifier: GPL-3.0-only
"""Playback the visitor starts by hand must work, however the player is built. Uses real (trusted) input.
Add --no-ext for a baseline: every "plays" test must pass there too."""
import json
import os
import shutil
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import run_tests as rt  # noqa: E402

playing, stopped = rt.playing, rt.stopped


def key(pg, k, code, vk):
    base = {"key": k, "code": code, "windowsVirtualKeyCode": vk}
    text = {} if k == "Tab" else {"text": "\r" if k == "Enter" else k}
    pg.s.call("Input.dispatchKeyEvent", {"type": "keyDown", **text, **base}, session=pg.sid)
    pg.s.call("Input.dispatchKeyEvent", {"type": "keyUp", **base}, session=pg.sid)


def space(pg):
    key(pg, " ", "Space", 32)


def tap(pg, x, y):
    pg.s.call("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]}, session=pg.sid)
    pg.s.call("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []}, session=pg.sid)


VIDEO_BTN = (30, 455)  # the native play button of a 900x500 video
AUDIO_BTN = (27, 527)

def tab(pg):
    key(pg, "Tab", "Tab", 9)


def hover(pg, x, y):
    pg.s.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y, "button": "none"}, session=pg.sid)


def press_all(pg, prefix):
    """Click every labeled control in turn, well apart (a play press stays valid for 5 seconds)."""
    pos = pg.eval("pos")
    for k in pos:
        if k.startswith(prefix):
            pg.click(*pos[k])
            time.sleep(0.5)


# (name, page, steps, expectation); a step is a number (seconds to wait) or a function of the page
TESTS = [
    ("native play button, large video", "/m-native.html", [lambda p: p.click(*VIDEO_BTN), 1],
     lambda r: playing(r["v"]) and stopped(r["a"])),
    ("click in the middle of a native video", "/m-native.html", [lambda p: p.click(450, 230), 1.2], lambda r: playing(r["v"])),
    ("Space on a focused native video", "/m-native.html", [lambda p: p.eval("v.focus()"), space, 1], lambda r: playing(r["v"])),
    ("tap on the native play button", "/m-native.html", [lambda p: tap(p, *VIDEO_BTN), 1], lambda r: playing(r["v"])),
    ("native <audio> play button", "/m-native.html", [lambda p: p.click(*AUDIO_BTN), 1],
     lambda r: playing(r["a"]) and stopped(r["v"])),
    ("native play right after a click elsewhere", "/m-native.html",
     [lambda p: p.click(100, 575), 0.3, lambda p: p.click(*VIDEO_BTN), 1], lambda r: playing(r["v"])),
    ("native pause, then play again", "/m-native.html",
     [lambda p: p.click(*VIDEO_BTN), 1, lambda p: p.click(*VIDEO_BTN), 0.5, lambda p: p.click(*VIDEO_BTN), 1], lambda r: playing(r["v"])),
    ("native replay long after the end", "/m-native-ended.html",
     [lambda p: p.click(*VIDEO_BTN), 8, lambda p: p.click(*VIDEO_BTN), 1.5], lambda r: r["plays"] == 2 and r["ended"] >= 1),
    ("native controls in a closed shadow root", "/m-native-shadow.html", [lambda p: p.click(30, 275), 1],
     lambda r: playing(r["c"]) and stopped(r["o"])),
    ("native controls in an open shadow root", "/m-native-shadow.html", [lambda p: p.click(30, 595), 1],
     lambda r: playing(r["o"]) and not playing(r["c"])),
    ("native controls in a cross-origin embed", "/m-native-frame.html", [lambda p: p.click(30, 355), 1.2],
     lambda r: playing(r["child"])),
    ("delegated Play button, player elsewhere", "/m-delegated.html", [lambda p: p.click(60, 40), 1], lambda r: playing(r["a"])),
    ("icon-only play button, starts after a delay", "/m-delegated.html", [lambda p: p.click(60, 120), 1.7], lambda r: playing(r["b"])),
    ("Play link, starts after a delay", "/m-delegated.html", [lambda p: p.click(50, 190), 1.7], lambda r: playing(r["c"])),
    ("play buttons in many spellings", "/m-labels.html", [lambda p: press_all(p, "y"), 0.6],
     lambda r: all(v for k, v in r.items() if k[0] == "y")),
    ("delegated Play handler on mousedown", "/m-press.html", [lambda p: p.click(60, 40), 1], lambda r: playing(r["a"])),
    ("Play link that navigates within the app", "/m-press.html", [lambda p: p.click(60, 160), 1.5], lambda r: playing(r["c"])),
    ("a retrying player doesn't steal the press", "/m-press.html?thief", [1.5, lambda p: p.click(60, 220), 1.5],
     lambda r: playing(r["d"]) and (stopped(r["thief"]) or not rt.WITH_EXT)),
    ("Tab to the native play button, Enter", "/m-native.html",
     [lambda p: hover(p, 1100, 700), lambda p: p.eval("v.focus()"), tab, lambda p: key(p, "Enter", "Enter", 13), 1], lambda r: playing(r["v"])),
    ("closed declarative root: bar below the video", "/m-closed-far.html", [lambda p: p.click(50, 475), 1], lambda r: playing(r["c"])),
    ("closed root: icon button far from its player", "/m-closed-far.html", [lambda p: p.click(50, 520), 1.3], lambda r: playing(r["s"])),
    ("K shortcut handled page-wide", "/m-shortcut.html", [lambda p: key(p, "k", "KeyK", 75), 1], lambda r: playing(r["v"])),
    ("Space shortcut handled page-wide", "/m-shortcut.html", [space, 1], lambda r: playing(r["v"])),
    ("Space shortcut acting on key release", "/m-shortcut.html?up", [space, 1], lambda r: playing(r["v"])),
    ("K shortcut, video parked outside its player box", "/m-shortcut.html?parked", [lambda p: key(p, "k", "KeyK", 75), 1],
     lambda r: playing(r["v"])),
    ("native controls in an about:blank frame", "/m-native-blank.html", [lambda p: p.click(30, 355), 1], lambda r: playing(r["v"])),
    ("native controls of a fullscreen video", "/m-fullscreen.html",
     [lambda p: p.click(100, 340), 1.2, lambda p: p.click(30, p.eval("innerHeight") - 45), 1], lambda r: r["fs"] and playing(r["v"])),
    ("native play of a blocked next video", "/m-native-next.html",
     [lambda p: p.click(30, 275), 5, lambda p: p.click(100, 340), lambda p: hover(p, 300, 150), 2] +
     ([lambda p: p.click(30, 275), 1] if rt.WITH_EXT else []), lambda r: r["src"] == "clip.webm" and playing(r["v"])),
    ("muted by hand, then played: stays muted", "/m-mute.html", [0.5, lambda p: p.click(842, 473), 0.5] + ([lambda p: p.click(27, 473), 1] if rt.WITH_EXT else []),
     lambda r: playing(r["v"]) and r["v"]["muted"] is True),
]
BLOCK_TESTS = [
    ("blocked: near misses of play buttons", "/m-labels.html", [lambda p: press_all(p, "n"), 0.6],
     lambda r: not any(v for k, v in r.items() if k[0] == "n")),
    ("blocked: feed opened by a Watch link", "/m-press.html", [lambda p: p.click(60, 100), 1.5], lambda r: stopped(r["b"])),
    ("blocked: next native video via the autoplay attribute, hovered", "/m-native-next.html",
     [lambda p: p.click(30, 275), 5, lambda p: p.click(100, 340), lambda p: hover(p, 300, 150), 2], lambda r: r["ended"] == 1 and r["src"] == "clip.webm" and stopped(r["v"])),
    ("blocked: Space that scrolls the page", "/m-shortcut.html?scroll", [space, 1], lambda r: stopped(r["v"])),
    ("blocked: K with the video out of view", "/m-shortcut.html?below", [lambda p: key(p, "k", "KeyK", 75), 1],
     lambda r: stopped(r["v"])),
    ("blocked: K typed into a text field", "/m-shortcut.html", [lambda p: p.eval("t.focus()"), lambda p: key(p, "k", "KeyK", 75), 1],
     lambda r: stopped(r["v"])),
    ("blocked: page tampered with RegExp", "/m-tamper.html", [lambda p: p.click(60, 40), 1], lambda r: stopped(r["a"])),
    ("blocked: a second player riding on a Play press", "/m-delegated.html", [lambda p: p.click(60, 40), 1.2],
     lambda r: playing(r["a"]) and stopped(r["f"])),
    ("blocked: page-wide listener on an unrelated button", "/m-delegated.html",
     [lambda p: p.click(60, 280), 0.5, lambda p: p.click(60, 360), 1], lambda r: stopped(r["d"]) and stopped(r["e"])),
    ("blocked: native-controls video after a click elsewhere", "/m-native-bypass.html", [lambda p: p.click(100, 340), 1.5],
     lambda r: stopped(r["v"])),
]


def main():
    only = [a for a in sys.argv[3:] if not a.startswith("--")]
    servers = rt.start_servers()
    proc, profile = rt.launch()
    passed = total = 0
    try:
        s = rt.Session(rt.PORT)
        if rt.WITH_EXT:
            rt.ext_sw(s)
        for name, path, steps, expect in TESTS + (BLOCK_TESTS if rt.WITH_EXT else []):
            if only and not any(o in path for o in only):
                continue
            pg = rt.Page(s, rt.A + path)
            time.sleep(1.2)
            for step in steps:
                if callable(step):
                    step(pg)
                else:
                    time.sleep(step)
            r = pg.eval("window.check()")
            try:
                ok = bool(expect(r))
            except Exception:
                ok = False
            total += 1
            passed += ok
            print(("PASS " if ok else "FAIL ") + name + ("" if ok else "  " + json.dumps(r)[:500]), flush=True)
            pg.close()
        print(f"\n{passed}/{total} passed")
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except Exception:
            proc.kill()
        for p in servers:
            p.terminate()
        shutil.rmtree(profile, ignore_errors=True)


if __name__ == "__main__":
    main()
