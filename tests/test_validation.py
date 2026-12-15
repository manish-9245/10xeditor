"""Input validation at the edge: project names through safe(), URLs through _public_https()."""
from _common import done, ok, raises, s

for good in ("reel", "my_reel-2", "a.b", "X" * 64):
    ok(s.safe(good) == good, f"safe() accepts {good[:10]!r}")
for bad in ("", ".hidden", "../up", "a/b", "a b", "x" * 65, "semi;colon", "$(rm)"):
    raises(s.safe, bad, contains="project name")
raises(s.pdir, "../../etc", contains="project name")

for bad, why in (("file:///etc/passwd", "https"), ("http://example.com/x.mp4", "https"), ("ftp://example.com/x", "https"),
                 ("https://127.0.0.1/x", "non-public"), ("https://localhost/x", "non-public"), ("https://10.0.0.5/x", "non-public"),
                 ("https://192.168.1.1/x", "non-public"), ("https://169.254.169.254/latest", "non-public"), ("https://[::1]/x", "non-public"),
                 ("https:///nohost", "https")):
    raises(s._public_https, bad, contains=why)
s._public_https("https://1.1.1.1/x")   # a public IP literal: no DNS needed
ok(True, "_public_https accepts a public address")

raises(s.ensure_track, {"tracks": []}, "Z1", contains="track must look like")
for bad_amount in (0, -5):   # a block size of frame/amount: zero would divide by zero inside the render
    raises(s.ec_region_fx, "no-such-project", 0, 1, "pixelate", amount=bad_amount, contains="amount > 0")
ok(s.rate("30000/1001") == [30000, 1001] and s.rate("25") == [25, 1], "rate() parses frame rates")

done(__file__)
