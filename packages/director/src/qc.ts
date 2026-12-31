/**
 * QC checks over a project IR. Pure and deterministic: the same project and
 * options always produce the same report, so eval fixtures can assert on it.
 * Loudness is checked against an explicit target field; without a measured
 * value it reports "unmeasured" instead of pretending to have analysed audio.
 */
import { validateProject, type Project } from "../../core-ir/src/index.ts";
import { projectStats } from "./summary.ts";
import type { QcIssue, QcOptions, QcReport } from "./types.ts";

/** Greedy word-wrap at the hard per-line limit; explicit newlines are
 *  honoured as authored line breaks. A single over-long word stays whole
 *  on its own line so the caller can flag it. */
function wrapCaptionLines(text: string, maxCharsPerLine: number): string[] {
  // Authored line breaks are the actual line splits: validate them as-is.
  if (text.includes("\n")) return text.split("\n");
  const lines: string[] = [];
  for (const authored of text.split("\n")) {
    let line = "";
    for (const word of authored.split(/\s+/).filter(Boolean)) {
      if (line && line.length + 1 + word.length > maxCharsPerLine) {
        lines.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    lines.push(line);
  }
  return lines;
}

export function runQc(project: Project, opts: QcOptions = {}): QcReport {
  const issues: QcIssue[] = [];
  // Malformed projects: report structural errors instead of crashing on
  // dereferences after validation has already flagged them.
  const malformed: string[] = [];
  if (!project || typeof project !== "object") malformed.push("project must be an object");
  else {
    if (!Array.isArray(project.assets)) malformed.push("project.assets must be an array");
    if (!Array.isArray(project.colourGrades)) malformed.push("project.colourGrades must be an array");
    if (!project.timeline || typeof project.timeline !== "object") malformed.push("project.timeline must be an object");
    else if (!Array.isArray(project.timeline.tracks)) malformed.push("project.timeline.tracks must be an array");
  }
  if (malformed.length > 0) {
    const target = opts.targetLufs ?? -14;
    return {
      ok: false,
      issues: malformed.map((message) => ({ severity: "error" as const, code: "invalid_project", message })),
      counts: { error: malformed.length, warning: 0, info: 0 },
      loudness: {
        targetLufs: target, measuredLufs: opts.measuredLufs, status: "no-audio",
        truePeakCeilingDbtp: opts.truePeakCeilingDbtp ?? -1,
        measuredTruePeakDbtp: opts.measuredTruePeakDbtp,
      },
      metrics: {
        cutDensityPerMinute: 0, captionMaxCharsPerSec: 0, captionMaxLines: 0,
        skinHueDeviationProxy: 0, maxZoomJump: 0, maxReframeJump: 0,
      },
      stats: { durationMs: 0, videoClips: 0, audioClips: 0, captionClips: 0, grades: 0, hasMusic: false },
    };
  }
  const targetLufs = opts.targetLufs ?? -14;
  const tolerance = opts.loudnessToleranceLu ?? 1;
  const fontPx = opts.captionFontSizePx ?? 54;
  const warnCps = opts.warnCaptionCharsPerSec ?? 17;
  const maxCps = opts.maxCaptionCharsPerSec ?? 20;
  const truePeakCeiling = opts.truePeakCeilingDbtp ?? -1;
  const maxCutsPerMinute = opts.maxCutsPerMinute ?? 12;
  const add = (i: QcIssue) => issues.push(i);

  // Structural invariants from core-ir (dangling refs, bad timings, ...).
  for (const issue of validateProject(project)) {
    // Overlaps get a QC-specific check below (audio included); skip duplicates.
    if (issue.code === "clip_overlap") continue;
    add({ severity: issue.severity, code: issue.code, message: issue.message, path: issue.path });
  }

  const assetById = new Map(
    project.assets.filter((a) => a && typeof a === "object").map((a) => [a.id, a]),
  );
  const gradeIds = new Set(
    project.colourGrades.filter((g) => g && typeof g === "object").map((g) => g.id),
  );
  const timelineWidth = Number.isFinite(project.timeline.width) ? project.timeline.width : 0;
  const timelineHeight = Number.isFinite(project.timeline.height) ? project.timeline.height : 0;
  // Caption safe area: keep text inside the middle 90% width; estimate how
  // many characters fit on one line at the caption font size.
  const charsPerLine = Math.max(12, Math.floor((timelineWidth * 0.9) / (fontPx * 0.55)));
  let audioClips = 0;
  let videoClips = 0;
  let captionMaxCps = 0;
  let captionMaxLines = 0;
  let maxZoomJump = 0;
  let maxReframeJump = 0;
  const videoShotLengths: number[] = [];
  let captionWords = 0;
  let captionSpanMs = 0;

  // The renderer uses the first non-muted video track as the picture
  // track and skips muted tracks entirely; QC mirrors that.
  const pictureTrack = project.timeline.tracks.find(
    (tr) => tr && tr.kind === "video" && !tr.muted && Array.isArray(tr.clips) && tr.clips.length > 0,
  );
  let captionClips = 0;
  let renderedDurationMs = 0;
  for (const track of project.timeline.tracks) {
    if (!track || typeof track !== "object" || track.muted || !Array.isArray(track.clips)) continue;
    const clips = [...track.clips]
      .filter((c) => c && typeof c === "object" && Number.isFinite(c.startMs) && Number.isFinite(c.durationMs))
      .sort((a, b) => a.startMs - b.startMs);
    // Rendered duration: picture + audio + caption tracks only (muted and
    // secondary video/effect tracks do not extend the export).
    if (track === pictureTrack || track.kind === "audio" || track.kind === "caption") {
      for (const clip of clips) {
        renderedDurationMs = Math.max(renderedDurationMs, clip.startMs + clip.durationMs);
      }
    }
    if (track.kind === "caption") captionClips += clips.length;
    clips.forEach((clip, i) => {
      const at = { trackId: track.id, clipId: clip.id, path: `${track.id}/${clip.id}` };
      if (track.kind === "audio") audioClips += 1;
      if (track === pictureTrack) { videoClips += 1; videoShotLengths.push(clip.durationMs); }
      for (const property of ["scale", "cropScale"] as const) {
        const kfs = (clip.keyframes ?? []).filter((k) => k.property === property && typeof k.value === "number")
          .sort((a, b) => a.atMs - b.atMs);
        for (let ki = 1; ki < kfs.length; ki++) {
          const delta = Math.abs((kfs[ki].value as number) - (kfs[ki - 1].value as number));
          const dt = kfs[ki].atMs - kfs[ki - 1].atMs;
          if (property === "scale") maxZoomJump = Math.max(maxZoomJump, delta);
          else maxReframeJump = Math.max(maxReframeJump, delta);
          if (delta > 0.25 && dt < 250) {
            add({
              ...at, severity: "warning", code: property === "scale" ? "zoom_jump" : "reframe_jump",
              message: `clip "${clip.id}" ${property} jumps ${delta.toFixed(2)} in ${dt}ms (visible pop, not a motivated punch-in)`,
              fix: "Ease the move over >=250ms or make it a deliberate cut to a new framing (>=10% delta).",
            });
          }
        }
      }

      const next = clips[i + 1];
      if (next && next.startMs < clip.startMs + clip.durationMs) {
        add({
          ...at, severity: track.kind === "audio" ? "warning" : "error", code: "clip_overlap",
          message: `clip "${clip.id}" overlaps "${next.id}" on track "${track.id}" by ${clip.startMs + clip.durationMs - next.startMs}ms`,
          fix: "Trim or move one clip so the track is sequential.",
        });
      }
      if (track === pictureTrack && next) {
        const gap = next.startMs - (clip.startMs + clip.durationMs);
        if (gap > 500) {
          add({
            ...at, severity: "error", code: "black_gap",
            message: `${gap}ms black gap after clip "${clip.id}" on track "${track.id}"`,
            fix: "Close the gap or cover it with B-roll / a title.",
          });
        }
      }
      if (track === pictureTrack && i === 0 && clip.startMs > 1000) {
        add({
          ...at, severity: "warning", code: "black_leading_gap",
          message: `first video clip starts at ${clip.startMs}ms; viewers see black first`,
          fix: "Move the first clip to 0 or add an intro card.",
        });
      }
      if (track === pictureTrack && clip.opacity === 0) {
        add({
          ...at, severity: "error", code: "black_clip",
          message: `video clip "${clip.id}" has opacity 0 (renders black)`,
          fix: "Raise opacity or remove the clip.",
        });
      }
      if (track === pictureTrack && /^(black|blank|slug)$/i.test(clip.label ?? "")) {
        add({
          ...at, severity: "warning", code: "black_clip",
          message: `video clip "${clip.id}" is labelled "${clip.label}"`,
          fix: "Replace the slug with real footage before export.",
        });
      }

      // Missing / dangling assets.
      if (clip.assetId && !assetById.has(clip.assetId)) {
        add({
          ...at, severity: "error", code: "missing_asset",
          message: `clip "${clip.id}" references unknown asset "${clip.assetId}"`,
          fix: "Relink the media or remove the clip.",
        });
      }
      const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
      if (asset?.durationMs !== undefined && (clip.inMs ?? 0) + clip.durationMs > asset.durationMs) {
        add({
          ...at, severity: "error", code: "clip_beyond_asset",
          message: `clip "${clip.id}" runs past the end of asset "${asset.id}" (${asset.durationMs}ms)`,
          fix: "Trim the clip to the available source media.",
        });
      }
      if (clip.gradeId && !gradeIds.has(clip.gradeId)) {
        add({
          ...at, severity: "error", code: "missing_grade",
          message: `clip "${clip.id}" references unknown grade "${clip.gradeId}"`,
          fix: "Apply an existing grade or clear the reference.",
        });
      }
      if (track.kind === "audio" && clip.gainDb !== undefined) {
        if (clip.gainDb > 6) {
          add({ ...at, severity: "warning", code: "gain_hot", message: `audio clip "${clip.id}" gain +${clip.gainDb}dB risks clipping`, fix: "Lower gain; normalise to the loudness target instead." });
        } else if (clip.gainDb < -24) {
          add({ ...at, severity: "warning", code: "gain_quiet", message: `audio clip "${clip.id}" gain ${clip.gainDb}dB is likely inaudible`, fix: "Raise gain toward the loudness target." });
        }
      }

      // Caption safe area + readability.
      if (track.kind === "caption" || clip.caption) {
        const text = clip.caption?.text ?? "";
        if (track.kind === "caption" && !text.trim()) {
          add({ ...at, severity: "error", code: "empty_caption", message: `caption clip "${clip.id}" has no text`, fix: "Add text or delete the clip." });
        }
        // Cue hard gates apply to every displayed caption: the renderer
        // burns in caption-track cues AND caption text on video clips.
        if (text && (track.kind === "caption" || track.kind === "video")) {
          const vertical = timelineHeight > timelineWidth;
          const maxCharsPerLine = vertical ? 25 : 42;
          const maxLines = vertical ? 3 : 2;
          const wrapped = wrapCaptionLines(text, maxCharsPerLine);
          const lines = Math.max(Math.ceil(text.length / charsPerLine), wrapped.length);
          captionMaxLines = Math.max(captionMaxLines, lines);
          const longestLine = Math.max(0, ...wrapped.map((l) => l.length));
          if (wrapped.length > maxLines || longestLine > maxCharsPerLine) {
            add({
              ...at, severity: "error", code: "caption_line_too_long",
              message: `caption "${text.slice(0, 40)}…" wraps to ${wrapped.length} line(s), longest ${longestLine} chars (hard gate: ${maxLines} lines x ${maxCharsPerLine} chars)`,
              fix: "Split into shorter cues.",
            });
          }
          if (clip.durationMs < 830) {
            add({
              ...at, severity: "error", code: "caption_cue_too_short",
              message: `caption cue "${clip.id}" is ${clip.durationMs}ms (hard gate: >=830ms)`,
              fix: "Hold the cue at least 0.83s.",
            });
          } else if (clip.durationMs > 7000) {
            add({
              ...at, severity: "error", code: "caption_cue_too_long",
              message: `caption cue "${clip.id}" is ${clip.durationMs}ms (hard gate: <=7s)`,
              fix: "Split the cue.",
            });
          }
          if (lines > maxLines) {
            add({
              ...at, severity: "warning", code: "caption_safe_area",
              message: `caption "${text.slice(0, 40)}…" needs ~${lines} lines at ${fontPx}px in a ${timelineWidth}px frame (safe area is ${maxLines} lines / ${charsPerLine} chars)`,
              fix: "Split into shorter caption clips (max ~4 words each).",
            });
          }
          const cps = text.length / Math.max(0.1, clip.durationMs / 1000);
          captionMaxCps = Math.max(captionMaxCps, cps);
          if (track.kind === "caption") {
            captionWords += text.split(/\s+/).filter(Boolean).length;
            captionSpanMs += clip.durationMs;
          }
          if (cps > warnCps) {
            add({
              ...at, severity: cps > maxCps ? "error" : "warning", code: "caption_too_fast",
              message: `caption "${text.slice(0, 40)}…" reads at ${cps.toFixed(1)} chars/sec (target <=${warnCps}, hard gate ${maxCps})`,
              fix: "Hold the caption longer or split it.",
            });
          }
        }
        for (const kf of clip.keyframes ?? []) {
          if ((kf.property === "captionY" || kf.property === "captionX") && typeof kf.value === "number") {
            if (kf.value < 0.08 || kf.value > 0.92) {
              add({
                ...at, severity: "error", code: "caption_safe_area",
                message: `caption clip "${clip.id}" ${kf.property}=${kf.value} is outside the 8%-92% safe area`,
                fix: "Keep captions inside the title-safe area (captionY ~0.85).",
              });
            }
          }
        }
        for (const word of clip.caption?.words ?? []) {
          if (word.startMs < 0 || word.endMs > clip.durationMs) {
            add({
              ...at, severity: "error", code: "caption_word_outside_clip",
              message: `word "${word.text}" (${word.startMs}-${word.endMs}ms) falls outside caption clip "${clip.id}" (${clip.durationMs}ms)`,
              fix: "Re-time word timings to be clip-relative.",
            });
            break;
          }
        }
      }
    });
  }

  for (const asset of project.assets) {
    if (!asset || typeof asset !== "object") continue;
    if (!asset.uri) {
      add({ severity: "error", code: "missing_asset", path: `assets/${asset.id}`, message: `asset "${asset.id}" has no uri`, fix: "Relink the media file." });
    } else if (/^https?:\/\//i.test(asset.uri)) {
      add({ severity: "warning", code: "remote_asset", path: `assets/${asset.id}`, message: `asset "${asset.id}" uri is remote; the daemon never fetches implicitly`, fix: "Download the asset locally and relink." });
    }
  }
  let skinHueDeviationProxy = 0;
  for (const grade of project.colourGrades) {
    if (!grade || typeof grade !== "object") continue;
    const slope = grade.cdl?.slope ?? [1, 1, 1];
    const spread = Math.max(...slope) - Math.min(...slope);
    skinHueDeviationProxy = Math.max(skinHueDeviationProxy, spread);
    if (grade.cdl && grade.cdl.saturation > 1.3) {
      add({
        severity: "warning", code: "skin_tone_risk", path: `colourGrades/${grade.id}`,
        message: `grade "${grade.id}" saturation ${grade.cdl.saturation} risks orange skin (cap ~1.25, protect skin secondaries)`,
        fix: "Lower global saturation; concentrate colour in 1-2 hue families.",
      });
    }
    if (grade.lut && grade.lut.intensity > 0.7) {
      add({
        severity: "warning", code: "lut_too_strong", path: `colourGrades/${grade.id}`,
        message: `grade "${grade.id}" LUT intensity ${grade.lut.intensity} (human default 0.5-0.6, re-balance after)`,
        fix: "Dial the LUT back and re-balance exposure/skin.",
      });
    }
  }
  if (opts.measuredSkinHueDeviationDeg !== undefined) {
    const dev = opts.measuredSkinHueDeviationDeg;
    if (dev > 6) {
      add({
        severity: dev > 12 ? "error" : "warning", code: "skin_hue_deviation",
        message: `skin hue deviates ${dev}° from the skin-tone line (warn >6°, hard gate >12°)`,
        fix: "Fix white balance on neutrals first, then a gentle skin secondary.",
      });
    }
  }
  if (opts.textureRetention !== undefined && opts.textureRetention < 0.7) {
    add({
      severity: opts.textureRetention < 0.6 ? "error" : "warning", code: "texture_retention",
      message: `skin texture retention ${opts.textureRetention} (warn <0.7, hard gate <0.6) — plastic/waxy risk`,
      fix: "Blend processed skin with the original; remove the temporary, keep the permanent.",
    });
  }
  // Renderable audio = unmuted audio-track clips, or embedded picture
  // audio the caller has confirmed. MIDI project.music is not rendered
  // as audio, so it never counts as proof of sound.
  const hasRenderableAudio = audioClips > 0 || opts.hasEmbeddedAudio === true;
  if (videoClips > 0 && !hasRenderableAudio) {
    add({
      severity: "warning", code: "no_audio",
      message: project.music
        ? "timeline has video and MIDI music but no renderable audio (MIDI is not rendered); export would be silent"
        : "timeline has video but no audio clips or confirmed embedded audio",
      fix: "Add dialogue/music audio, confirm embedded audio, or confirm a silent export.",
    });
  }
  if (videoClips === 0) {
    add({ severity: "warning", code: "no_video", message: "timeline has no video clips", fix: "Add footage before export." });
  }

  // Loudness target field: explicit target, honest when unmeasured.
  let loudnessStatus: QcReport["loudness"]["status"];
  if (!hasRenderableAudio) {
    loudnessStatus = "no-audio";
  } else if (opts.measuredLufs === undefined) {
    loudnessStatus = "unmeasured";
    add({
      severity: "info", code: "loudness_unmeasured",
      message: `loudness target is ${targetLufs} LUFS but no measurement was supplied; run analysis before export`,
    });
  } else if (Math.abs(opts.measuredLufs - targetLufs) > tolerance) {
    loudnessStatus = "fail";
    add({
      severity: "error", code: "loudness_off_target",
      message: `measured ${opts.measuredLufs} LUFS vs target ${targetLufs} LUFS (tolerance ±${tolerance} LU)`,
      fix: "Normalise loudness to the target and re-measure.",
    });
  } else {
    loudnessStatus = "pass";
  }

  if (opts.measuredTruePeakDbtp !== undefined && opts.measuredTruePeakDbtp > truePeakCeiling) {
    add({
      severity: "error", code: "true_peak_over",
      message: `true peak ${opts.measuredTruePeakDbtp} dBTP exceeds ceiling ${truePeakCeiling} dBTP`,
      fix: "Limit to the ceiling; mastering hotter only adds damage.",
    });
    if (loudnessStatus === "pass") loudnessStatus = "fail";
  }
  const stats = {
    ...projectStats(project),
    durationMs: renderedDurationMs,
    videoClips,
    audioClips,
    captionClips,
  };
  const durationMin = Math.max(stats.durationMs / 60_000, 1 / 60);
  const cutDensityPerMinute = videoClips > 1 ? (videoClips - 1) / durationMin : 0;
  if (cutDensityPerMinute > maxCutsPerMinute && stats.durationMs >= 30_000) {
    add({
      severity: "warning", code: "cut_density_over_budget",
      message: `${cutDensityPerMinute.toFixed(1)} cuts/min exceeds restraint budget ${maxCutsPerMinute}/min for this format`,
      fix: "Hold through reactions; cut on thought changes, not on a metronome.",
    });
  }
  let shotLengthCv: number | undefined;
  if (videoShotLengths.length >= 5) {
    const mean = videoShotLengths.reduce((a, b) => a + b, 0) / videoShotLengths.length;
    const variance = videoShotLengths.reduce((a, b) => a + (b - mean) ** 2, 0) / videoShotLengths.length;
    shotLengthCv = mean > 0 ? Math.sqrt(variance) / mean : 0;
    if (shotLengthCv < 0.35) {
      add({
        severity: "warning", code: "uniform_shot_lengths",
        message: `shot-length variation CV ${shotLengthCv.toFixed(2)} (<0.35) reads as slideshow rhythm`,
        fix: "Vary shot lengths by section: hook fast, emotional beat long.",
      });
    }
  }
  const wordsPerMinute = captionSpanMs > 0 ? captionWords / (captionSpanMs / 60_000) : undefined;
  if (wordsPerMinute !== undefined && captionSpanMs >= 30_000 && (wordsPerMinute > 210 || wordsPerMinute < 140)) {
    add({
      severity: "warning", code: "speech_rate",
      message: `speech rate ~${Math.round(wordsPerMinute)} wpm (talking-head target 180-200; >210 rushed, <140 dragging)`,
      fix: wordsPerMinute > 210 ? "Restore some pauses/breaths." : "Tighten dead air between thoughts.",
    });
  }
  const counts = { error: 0, warning: 0, info: 0 };
  for (const issue of issues) counts[issue.severity] += 1;
  return {
    ok: counts.error === 0,
    issues,
    counts,
    loudness: {
      targetLufs, measuredLufs: opts.measuredLufs, status: loudnessStatus,
      truePeakCeilingDbtp: truePeakCeiling, measuredTruePeakDbtp: opts.measuredTruePeakDbtp,
    },
    metrics: {
      cutDensityPerMinute: Number(cutDensityPerMinute.toFixed(2)),
      captionMaxCharsPerSec: Number(captionMaxCps.toFixed(1)),
      captionMaxLines,
      skinHueDeviationProxy: Number(skinHueDeviationProxy.toFixed(3)),
      maxZoomJump: Number(maxZoomJump.toFixed(3)),
      maxReframeJump: Number(maxReframeJump.toFixed(3)),
      wordsPerMinute: wordsPerMinute !== undefined ? Math.round(wordsPerMinute) : undefined,
      shotLengthCv: shotLengthCv !== undefined ? Number(shotLengthCv.toFixed(2)) : undefined,
    },
    stats,
  };
}
