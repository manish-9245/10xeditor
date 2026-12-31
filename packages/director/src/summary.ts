import { timelineDurationMs, type Project } from "../../core-ir/src/index.ts";
import type { ProjectStats, ProjectSummary } from "./types.ts";

export function summarizeProject(project: Project): ProjectSummary {
  const tracks = project.timeline.tracks.map((track) => ({
    id: track.id,
    kind: track.kind,
    name: track.name,
    clips: track.clips.map((clip) => ({
      id: clip.id,
      startMs: clip.startMs,
      durationMs: clip.durationMs,
      inMs: clip.inMs,
      assetId: clip.assetId,
      label: clip.label,
      opacity: clip.opacity,
      gainDb: clip.gainDb,
      gradeId: clip.gradeId,
      captionText: clip.caption?.text,
      words: clip.caption?.words?.map((w) => ({ ...w })),
      keyframes: clip.keyframes?.map((k) => ({ ...k })),
    })),
  }));
  const count = (kind: string) =>
    tracks.filter((t) => t.kind === kind).reduce((n, t) => n + t.clips.length, 0);
  return {
    projectId: project.id,
    name: project.name,
    durationMs: timelineDurationMs(project),
    timeline: {
      width: project.timeline.width,
      height: project.timeline.height,
      fps: project.timeline.fps,
      aspect: project.timeline.height > 0 ? project.timeline.width / project.timeline.height : 0,
    },
    tracks,
    assets: project.assets.map((a) => ({ id: a.id, kind: a.kind, name: a.name, durationMs: a.durationMs })),
    grades: project.colourGrades.map((g) => ({ id: g.id, name: g.name })),
    hasMusic: project.music !== undefined,
    music: project.music
      ? { bpm: project.music.bpm, key: project.music.key, trackCount: project.music.tracks.length }
      : undefined,
    counts: {
      videoClips: count("video"),
      audioClips: count("audio"),
      captionClips: count("caption"),
      assets: project.assets.length,
      ops: project.opLog.length,
    },
  };
}

export function projectStats(project: Project): ProjectStats {
  const tracks = Array.isArray(project?.timeline?.tracks) ? project.timeline.tracks : [];
  const count = (kind: string) =>
    tracks
      .filter((t) => t && typeof t === "object" && t.kind === kind && Array.isArray(t.clips))
      .reduce((n, t) => n + t.clips.length, 0);
  return {
    durationMs: timelineDurationMs(project),
    videoClips: count("video"),
    audioClips: count("audio"),
    captionClips: count("caption"),
    grades: Array.isArray(project?.colourGrades) ? project.colourGrades.length : 0,
    hasMusic: project?.music !== undefined,
    musicBpm: project?.music?.bpm,
  };
}
