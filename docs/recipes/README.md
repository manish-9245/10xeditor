# Recipe frames

Frames from the macOS check of `subject_matte`, `behind_subject`, `stylize` and `capture_webpage` (issue #8), made on a GitHub macOS runner.

Source footage: "Cosplayer of Ai Asato giving heart hand gesture 20200823a.jpg" on Wikimedia Commons (CC0), made into a 6 s push-in. It is a still photo, so hair edges and fast motion were not tested on moving footage.

- `behind.jpg`: `behind_subject(..., "BEHIND", size=160)`, the word passes behind the person.
- `matte.jpg`: three frames of `subject_matte(..., 0.5, 4, 12)`, source on the left, cut-out over magenta on the right.
- `looks.jpg`: every `stylize` look on the same frame.
- `web-mobile.jpg`: `capture_webpage("demo", "https://example.com", mobile=True)`.
