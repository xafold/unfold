// The video half of record.mjs and video.mjs: timed frames and timed clips to one MP4 (H.264 + AAC), or a fast GIF.
// Needs ffmpeg. It runs no browser, so `node video.mjs --check` tests it with made-up frames.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function run(cmd, list) {
  const r = spawnSync(cmd, list, { encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`${cmd} failed: ${(r.error?.message ?? r.stderr ?? r.stdout ?? "").slice(-2000)}`);
  return r.stdout;
}

// frames: [{ file, t }] with t in ms on one clock, in order. Each frame shows until the next one; the last one for `tail` ms.
// Writes <work>/frames.txt (ffmpeg's concat list with real durations) and returns its path.
export function frameList(frames, work, tail = 100) {
  const list = frames.map((f, i) => `file '${f.file}'\nduration ${(((frames[i + 1]?.t ?? f.t + tail) - f.t) / 1000).toFixed(3)}`);
  list.push(`file '${frames.at(-1).file}'`);
  const file = join(work, "frames.txt");
  writeFileSync(file, list.join("\n"));
  return file;
}

// clips: [{ file, t }] on the same clock as the frames. Each clip starts t - t0 ms into the video.
export function mixFilter(clips, t0) {
  const delays = clips.map((c, i) => `[${i + 1}:a]adelay=${Math.max(0, Math.round(c.t - t0))}:all=1[d${i}]`);
  return `${delays.join(";")};${clips.map((_, i) => `[d${i}]`).join("")}amix=inputs=${clips.length}:normalize=0[a]`;
}

// One MP4: the frames at their real times, and the clips laid under them at theirs. With no clips, no audio track.
export function muxMp4({ frames, clips = [], out, work, tail = 100, crf = 24 }) {
  const list = frameList(frames, work, tail);
  const audio = clips.length ? ["-filter_complex", mixFilter(clips, frames[0].t), "-map", "0:v", "-map", "[a]", "-c:a", "aac", "-b:a", "128k"] : ["-map", "0:v"];
  run("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, ...clips.flatMap((c) => ["-i", c.file]), ...audio,
    "-vf", "fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p", "-c:v", "libx264", "-crf", String(crf), "-preset", "slow", "-movflags", "+faststart", out]);
  return out;
}

// A silent GIF at `speed` x real time, `width` px wide, for a README.
export function gif({ frames, out, work, tail = 100, speed = 6, width = 720 }) {
  const list = frameList(frames, work, tail);
  run("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list,
    "-vf", `setpts=PTS/${speed},fps=10,scale=${width}:-1:flags=lanczos,split[x][y];[x]palettegen=max_colors=96:stats_mode=diff[p];[y][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`, out]);
  return out;
}

// What ffprobe sees in a file: { duration (s), video: { codec, width, height } | null, audio: { codec } | null }.
export function probe(file) {
  const info = JSON.parse(run("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name,width,height", "-of", "json", file]));
  const v = info.streams.find((s) => s.codec_type === "video");
  const a = info.streams.find((s) => s.codec_type === "audio");
  return { duration: Number(info.format.duration), video: v ? { codec: v.codec_name, width: v.width, height: v.height } : null, audio: a ? { codec: a.codec_name } : null };
}

// Loudness (dB, mean) of the audio between two times in s; about -91 for silence.
export function loudness(file, from, to) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-ss", String(from), "-t", String(to - from), "-i", file, "-map", "0:a", "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
  return Number(/mean_volume: (-?[\d.]+) dB/.exec(r.stderr)?.[1] ?? -91);
}
