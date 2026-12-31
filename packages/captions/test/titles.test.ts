import assert from "node:assert/strict";
import test from "node:test";
import {
  TITLE_TEMPLATES, escapeAssText, escapeDrawtextText, getTitleTemplate,
  hexToAssColour, resolveTitleLayout, safeAreaForAspect, titleAnimationStateAt,
  titleAssParts, titleDrawtextFilters, titlesToAss, validateTitleCard,
  type TitleCard,
} from "../src/titles.ts";

const card = (patch: Partial<TitleCard> = {}): TitleCard => ({
  id: "t1", templateId: "lower-third", text: "Manish Kumar",
  subtext: "Filmmaker", startMs: 500, durationMs: 3000, ...patch,
});

test("templates cover lower-third, big title, subtitle, quote, credits", () => {
  assert.deepEqual(TITLE_TEMPLATES.map((t) => t.id),
    ["lower-third", "big-title", "subtitle", "quote", "credits"]);
  assert.throws(() => getTitleTemplate("nope" as never), /unknown title template/);
});

test("safe areas differ per aspect and layout clamps inside them", () => {
  assert.ok(safeAreaForAspect(1080, 1920).bottom > safeAreaForAspect(1920, 1080).bottom);
  assert.ok(safeAreaForAspect(1080, 1920).right > safeAreaForAspect(1080, 1080).right);
  const layout = resolveTitleLayout(card(), 1080, 1920);
  assert.ok(layout.yPx <= 1920 - layout.safeAreaPx.bottom);
  assert.ok(layout.xPx >= layout.safeAreaPx.left);
  assert.ok(layout.maxWidthPx < 1080);
  // Font sizes scale with frame height.
  const small = resolveTitleLayout(card(), 540, 960);
  assert.ok(small.primarySizePx < layout.primarySizePx);
  assert.throws(() => safeAreaForAspect(0, 100), /positive/);
});

test("validation rejects bad cards with readable issues", () => {
  assert.deepEqual(validateTitleCard(card()), []);
  const issues = validateTitleCard(card({
    text: " ", durationMs: 50, textColor: "red", scale: 9,
    animation: { in: "spin" as never, out: "fade" },
  }));
  assert.ok(issues.some((i) => i.includes("text is required")));
  assert.ok(issues.some((i) => i.includes("durationMs")));
  assert.ok(issues.some((i) => i.includes("#rrggbb")));
  assert.ok(issues.some((i) => i.includes("scale")));
  assert.ok(issues.some((i) => i.includes("spin")));
});

test("animation state: fade, slide, typewriter, pop timing", () => {
  const fade = card({ animation: { in: "fade", out: "fade", inMs: 400, outMs: 400 } });
  assert.equal(titleAnimationStateAt(fade, 0).phase, "before");
  assert.equal(titleAnimationStateAt(fade, 500).opacity, 0);
  assert.ok(titleAnimationStateAt(fade, 700).opacity > 0.5); // ease-out
  assert.equal(titleAnimationStateAt(fade, 1500).phase, "hold");
  assert.equal(titleAnimationStateAt(fade, 1500).opacity, 1);
  assert.ok(titleAnimationStateAt(fade, 3450).opacity < 0.5);
  assert.equal(titleAnimationStateAt(fade, 3500).phase, "after");

  const slide = card({ animation: { in: "slide-left", out: "none", inMs: 500 } });
  const mid = titleAnimationStateAt(slide, 750);
  assert.ok(mid.offsetX < 0 && mid.offsetX > -0.08);
  assert.equal(titleAnimationStateAt(slide, 1500).offsetX, 0);

  const type = card({ text: "Hello world", animation: { in: "typewriter", out: "fade", typewriterMsPerChar: 50 } });
  assert.equal(titleAnimationStateAt(type, 500 + 200).visibleChars, 4);
  assert.equal(titleAnimationStateAt(type, 2000).visibleChars, 11);

  const pop = card({ templateId: "big-title" });
  assert.ok(titleAnimationStateAt(pop, 550).scale < 1);
  assert.equal(titleAnimationStateAt(pop, 2000).scale, 1);
});

test("ASS: styles, move/fad tags, accent bar, subtext sizing", () => {
  const ass = titlesToAss([card()], 1920, 1080);
  assert.match(ass, /PlayResX: 1920/);
  assert.match(ass, /Style: Title-lower-third-t1,Arial,54,&H00FFFFFF/);
  assert.match(ass, /\\move\(\d+,\d+,\d+,\d+,0,450\)/);
  assert.match(ass, /\\fad\(450,300\)/);
  assert.match(ass, /Manish Kumar\\N\{\\fs34\\1c&H00D8D4D4\\b0\}FILMMAKER/);
  // Accent bar is a vector drawing event on layer 1.
  assert.match(ass, /Dialogue: 1,.*\\p1\}m 0 0 l \d+ 0 l \d+ \d+ l 0 \d+\{\\p0\}/);
});

test("ASS: quote marks + attribution, credits order, escaping", () => {
  const ass = titlesToAss([
    card({ id: "q", templateId: "quote", text: "Ship {it} \\ now", subtext: "Ada" }),
    card({ id: "c", templateId: "credits", text: "Directed by", subtext: "Manish" }),
  ], 1920, 1080);
  assert.match(ass, /“Ship \\\{it\\\} \\\\ now”/);
  assert.match(ass, /— ADA/);
  assert.match(ass, /DIRECTED BY\\N.*Manish/);
  assert.equal(escapeAssText("a{b}\nc"), "a\\{b\\}\\Nc");
  assert.equal(hexToAssColour("#d4ff3a"), "&H003AFFD4");
  assert.throws(() => hexToAssColour("red"), /#rrggbb/);
});

test("ASS typewriter: chunked events, no per-chunk fade, bounded count", () => {
  const long = card({
    templateId: "big-title", text: "x".repeat(500), subtext: undefined,
    animation: { in: "typewriter", out: "fade", outMs: 300, typewriterMsPerChar: 20 },
    durationMs: 8000,
  });
  const { events } = titleAssParts([long], 1920, 1080);
  assert.ok(events.length <= 122, `events=${events.length}`);
  const chunks = events.slice(0, -1);
  assert.ok(chunks.every((e) => !e.includes("\\fad")), "chunks must not fade");
  assert.match(events[events.length - 1], /\\fad\(0,300\)/);
  assert.ok(events[0].includes("▌"));
});

test("ASS parts splice shape matches captions ASS format", () => {
  const { styles, events } = titleAssParts([card()], 1080, 1920);
  assert.equal(styles.length, 1);
  assert.equal(styles[0].split(",").length, 13); // render.ts Format fields
  assert.ok(events.every((e) => e.startsWith("Dialogue: ")));
  assert.throws(() => titleAssParts([card({ text: "" })], 100, 100), /invalid title card/);
});

test("drawtext builder escapes text and emits enable/alpha/slide", () => {
  assert.equal(escapeDrawtextText("a:b'c%d,e;f[g]\\h"),
    "a\\:b’c%d\\,e\\;f\\[g\\]\\\\h");
  const filters = titleDrawtextFilters([card()], { width: 1920, height: 1080 });
  assert.equal(filters.length, 2); // primary + subtext
  assert.match(filters[0], /drawtext=expansion=none:text='Manish Kumar'/);
  assert.match(filters[0], /enable='between\(t,0\.500,3\.500\)'/);
  assert.match(filters[0], /alpha='if\(lt\(t\\,0\.950\)/);
  assert.match(filters[0], /box=1:boxcolor=0x000000@0\.45/);
  assert.match(filters[1], /FILMMAKER/);
  const nasty = titleDrawtextFilters(
    [card({ templateId: "subtitle", subtext: undefined, text: "It's 100%: [ok],; \\" })],
    { width: 640, height: 360 },
  );
  assert.ok(nasty[0].includes("text='It’s 100%\\: \\[ok\\]\\,\\; \\\\'"), nasty[0]);
});

test("drawtext typewriter chunks are bounded with sequential windows", () => {
  const filters = titleDrawtextFilters([card({
    templateId: "subtitle", subtext: undefined, text: "Hello world, again",
    animation: { in: "typewriter", out: "none", typewriterMsPerChar: 40 },
  })], { width: 640, height: 360 });
  assert.equal(filters.length, 18);
  assert.match(filters[0], /text='H▌'/);
  assert.match(filters[17], /text='Hello world\\, again'/);
});
