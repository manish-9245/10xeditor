"""Version control for timelines: vc_commit, vc_log, vc_diff, vc_branch, vc_checkout, vc_merge."""
from _common import done, ok, project, raises, s, video

P = project("vc", width=640, height=360)
s.ingest(P, video("v.mp4", dur=4, audio=False))
s.add_clip(P, "a1", dur_s=1)
c0 = s.vc_commit(P, "first cut")
ok(c0["branch"] == "main" and c0["commit"], "first commit lands on main")
ok(s.vc_commit(P, "again")["note"].startswith("nothing changed"), "committing an unchanged timeline is a no-op")

s.add_clip(P, "a1", dur_s=1)
ok(s.vc_log(P)["uncommitted_changes"] is True, "vc_log sees uncommitted changes")
d = s.vc_diff(P)
ok(not d["identical"] and any("c2 added" in x for x in d["changes"]), "vc_diff reports the added clip")
raises(s.vc_checkout, P, "main", contains="uncommitted")
s.vc_commit(P, "second clip")
ok(len(s.vc_log(P)["log"]) == 2, "log has two commits")

b = s.vc_branch(P, "alt")
ok(b["branch"] == "alt", "branch created")
raises(s.vc_branch, P, "alt", contains="exists")
s.vc_checkout(P, "alt")
ok(s.vc_log(P)["branch"] == "alt", "checkout switches the branch")
s.trim_clip(P, "c1", dur_s=0.5)
s.vc_commit(P, "shorter first clip on alt")
s.vc_checkout(P, "main")
ok(s.find_clip(s.load(P), "c1")[1]["dur"] == 30, "main still has the 1 s clip")
m = s.vc_merge(P, "alt")
ok(m.get("merged") is not False, "merge of alt into main runs")
ok(s.find_clip(s.load(P), "c1")[1]["dur"] == 15, "merge brings the trim from alt")
ok(s.vc_diff(P, "HEAD", "working")["identical"], "the merge is committed: nothing left uncommitted")

done(__file__)
