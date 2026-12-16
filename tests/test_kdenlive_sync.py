"""sync_to_kdenlive against a stand-in for the Kdenlive window, so its checks run on any OS: which window counts as the project,
the English-menu check, the revert question, other dialogs and a failed menu click. The real window is checked on a Mac."""
from _common import done, ok, raises, s

s.new_project("live", 640, 360, "25/1")
s.new_project("li", 640, 360, "25/1")
f = s.pdir("live") / "live.kdenlive"


class Fake:
    """Answers the AppleScript that sync_to_kdenlive sends, from a list of window states."""

    def __init__(self, states, undo="false", revert="true", doc="missing value", click_rc=0, click_err="", button=True):
        self.states, self.undo, self.revert, self.doc, self.button = list(states), undo, revert, doc, button
        self.click_rc, self.click_err, self.pressed, self.calls = click_rc, click_err, [], 0

    def wins(self):
        self.cur = self.states[0] if len(self.states) == 1 else self.states.pop(0)
        return self.cur

    def osa(self, script, timeout=20):
        if "exists (first process" in script:
            return "true"
        if "name of every window" in script:
            return ", ".join(self.wins())
        if 'whose name starts with "Undo"' in script:
            if self.undo == "missing":
                raise RuntimeError("AppleScript failed: Can't get menu \"Edit\" (-1728)")
            return self.undo
        if 'exists menu item "Revert"' in script:
            return self.revert
        if "AXDocument" in script:
            return self.doc
        if "entire contents" in script:
            names = [w for w in self.cur if "Revert" in w]
            if names and self.button:
                self.pressed.append(names[0])
                return "clicked"
            return ""
        if "keystroke return" in script:
            self.pressed.append("return")
            self.states = [[w for w in self.cur if "Revert" not in w]]
        return ""

    def popen(self, *a, **k):
        fake = self

        class P:
            stderr = __import__("io").StringIO(fake.click_err)

            def poll(self):
                fake.calls += 1
                return fake.click_rc if fake.calls > 1 else None

            def kill(self):
                pass
        return P()


def run(fake, project="live", wait=4):
    s.sys.platform, s._osa, s.subprocess.Popen, s._time.sleep = "darwin", fake.osa, fake.popen, lambda t: None
    clock = [0.0]

    def tick():
        clock[0] += 0.5
        return clock[0]
    s._time.time = tick
    return s.sync_to_kdenlive(project, wait_s=wait)


main = "live / HD 720p 25 fps"
plat, osa, popen, sleep, now = s.sys.platform, s._osa, s.subprocess.Popen, s._time.sleep, s._time.time
try:
    # the revert question is answered, nothing else is pressed, and the file is written
    k = Fake([[main], [main, " Revert to last saved version"], [main]])
    r = run(k)
    ok(r["reloaded"] and r["confirmed_dialog"] and k.pressed == [" Revert to last saved version"], f"revert question answered: {r} {k.pressed}")
    ok(f.is_file(), "the .kdenlive file is written")

    # a revert question whose buttons accessibility does not name: Return presses its default button, Continue
    k = Fake([[main], [main, " Revert to last saved version"], [main]], button=False)
    r = run(k)
    ok(r["confirmed_dialog"] and k.pressed == ["return"], f"Return pressed when no button matched: {k.pressed}")

    # edits made in the window, shown by * in the title or by Edit > Undo: refused, and nothing written
    f.unlink()
    raises(run, Fake([["live* / HD 720p 25 fps"]]), contains="unsaved edits")
    ok(not f.exists(), "nothing written when the title shows unsaved edits")
    k = Fake([[main]], undo="true")
    raises(run, k, contains="Edit > Undo")
    ok(not f.exists() and k.pressed == [], "nothing written or pressed when Undo is available")
    s.export_kdenlive("live")

    # another project whose name only starts with or contains this one is not this one
    raises(run, Fake([["live2 / HD 720p 25 fps"]]), contains="does not show")
    raises(run, Fake([["my-live / HD 720p 25 fps"]]), contains="does not show")
    raises(run, Fake([[main]]), "li", contains="does not show")

    # a dialog that is not the revert question: nothing is pressed in it, and the call says so
    k = Fake([[main], [main, " Clip Problems"]])
    raises(run, k, wait=12, contains="Clip Problems")
    ok(k.pressed == [], f"nothing pressed in another dialog: {k.pressed}")

    # a dialog already open before the call: refused, nothing written
    f.unlink()
    raises(run, Fake([[main, "Edit Marker"]]), contains="dialog open")
    ok(not f.exists(), "nothing written while a dialog is open")

    # Kdenlive in another language: refused before anything is written
    raises(run, Fake([[main]], undo="missing"), contains="Switch Application Language")
    raises(run, Fake([[main]], revert="false"), contains="English")
    ok(not f.exists(), "nothing written when the menus are not found")

    # Kdenlive reports another file open: refused
    raises(run, Fake([[main]], doc="file:///Volumes/Other/live.kdenlive"), contains="not ")
    ok(not f.exists(), "nothing written when another file is open")

    # the menu click itself fails: an error, not a reported reload
    raises(run, Fake([[main]], click_rc=1, click_err="execution error: something broke (-2700)"), contains="could not be clicked")
    raises(run, Fake([[main]], click_rc=1, click_err="Can't get menu item \"Revert\" (-1728)"), contains="English")
finally:
    s.sys.platform, s._osa, s.subprocess.Popen, s._time.sleep, s._time.time = plat, osa, popen, sleep, now

done(__file__)
