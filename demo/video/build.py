"""Put the demo video together from the author's own recordings. No synthetic voice, no speed change.

    uv run --no-project --with pillow python demo/video/build.py split <voice file> [<voice file> …]
    uv run --no-project --with pillow python demo/video/build.py build

Everything recorded lives in demo/video/takes/ (not tracked):
    takes/voice/<scene>.wav     one file per scene, the author's voice
    takes/screen/*.mov          silent screen recordings, real time
    takes/timeline.json         which picture goes with which scene (see TIMELINE below)
    takes/out/                  the result: proof-of-call-demo.mp4, subtitles-en.srt, qa.json

`split` cuts one or more voice recordings at the silences between scenes (about two seconds) and writes one file
per scene, in the order of the narration sheet (demo/video/NARRATION.md, or the file named by VIDEO_NARRATION,
for example VIDEO_NARRATION=NARRATION-v2.md). It prints each scene's length so that a wrong cut is visible.

`build` makes one video segment per scene and joins them:
    card scene   the card is shown for as long as the voice of that scene lasts
    clip scene   the part of the screen recording from "in" to "out" plays at its recorded speed; if the voice is
                 longer, the last frame is held; if the clip is longer, the scene lasts as long as the clip
Subtitles are the lines of NARRATION.md, spread over each scene's voice in proportion to their length. They are the
script text: where the recorded words differ from the script, change one of the two before submitting.

TIMELINE (takes/timeline.json):
    {"scenes": [
      {"id": "C1", "card": "C1"},
      {"id": "D1", "clip": "screen/terminals.mov", "in": 12.0, "out": 26.5},
      …
    ]}
A clip scene may add "crop": [x, y, width, height] in source pixels to show one part of the recording.
"""
import json
import math
import os
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
TAKES = Path(os.environ.get("VIDEO_TAKES_DIR", HERE / "takes")).resolve()  # the override is for testing this script
OUT = TAKES / "out"
# The narration sheet decides the scenes and their order. VIDEO_NARRATION=NARRATION-v2.md selects the second version.
NARRATION_FILE = HERE / os.environ.get("VIDEO_NARRATION", "NARRATION.md")
WIDTH, HEIGHT, FPS, RATE = 1920, 1080, 30, 48000
LEAD, TAIL = 0.30, 0.45  # silence before and after the voice of a scene, in seconds


def run(args):
    done = subprocess.run(args, capture_output=True, text=True)
    if done.returncode != 0:
        sys.exit(f"command failed: {' '.join(map(str, args[:6]))} …\n{done.stderr[-1500:]}")
    return done


def duration(path):
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)]).stdout
    return float(out.strip())


def narration():
    """Scene id -> the English lines of the narration sheet, in script order."""
    text = NARRATION_FILE.read_text()
    blocks = re.split(r"(?m)^## ([A-Z]\d+) — .*$", text)
    lines = {}
    for i in range(1, len(blocks), 2):
        quoted = [line[2:].strip() for line in blocks[i + 1].splitlines() if line.startswith("> ")]
        assert quoted and blocks[i] not in lines, blocks[i]
        lines[blocks[i]] = " ".join(quoted)
    assert lines, f"no scenes found in {NARRATION_FILE.name}"
    return lines


SCENES = list(narration())


def split(files):
    """Cut the voice recordings at silences of 1.2 s or more; one piece per scene, in script order."""
    voice = TAKES / "voice"
    voice.mkdir(parents=True, exist_ok=True)
    pieces = []
    for file in files:
        total = duration(file)
        log = run(["ffmpeg", "-hide_banner", "-i", str(file), "-af", "silencedetect=noise=-35dB:d=1.2", "-f", "null", "-"]).stderr
        starts = [float(x) for x in re.findall(r"silence_start: ([\d.]+)", log)]
        ends = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", log)]
        edges = [0.0]
        for start, end in zip(starts, ends + [total]):
            edges += [start, end]
        edges.append(total)
        for begin, end in zip(edges[0::2], edges[1::2]):
            if end - begin > 0.6:
                pieces.append((file, max(0.0, begin - 0.08), min(total, end + 0.12)))
    if len(pieces) != len(SCENES):
        print(f"found {len(pieces)} pieces of speech, the script has {len(SCENES)} scenes:")
        for file, begin, end in pieces:
            print(f"  {Path(file).name}  {begin:7.2f} – {end:7.2f}  ({end - begin:.1f} s)")
        sys.exit("re-record with a clear pause between scenes, or cut by hand")
    words = narration()
    for scene, (file, begin, end) in zip(SCENES, pieces):
        target = voice / f"{scene}.wav"
        run(["ffmpeg", "-y", "-hide_banner", "-ss", f"{begin:.3f}", "-to", f"{end:.3f}", "-i", str(file), "-ac", "1", "-ar", str(RATE), str(target)])
        count = len(words[scene].split())
        print(f"{scene}  {end - begin:5.1f} s  {count:3d} words  {count / (end - begin):.2f} words/s")


def cues(text, start, length):
    """Subtitle cues for one scene: at most two lines of 42 characters, timed in proportion to their length."""
    from textwrap import wrap

    groups = []
    for sentence in re.split(r"(?<=[.?!:])\s+", text):  # a cue never runs across a sentence end
        rows = wrap(sentence, 42)
        groups += [rows[i : i + 2] for i in range(0, len(rows), 2)]
    total = sum(len(" ".join(group)) for group in groups)
    out, at = [], start
    for group in groups:
        share = length * len(" ".join(group)) / total
        out.append((at, at + share, group))
        at += share
    return out


def subtitle_png(rows, target):
    from PIL import Image, ImageDraw, ImageFont

    font_file = HERE / ".assets" / "dm-sans.ttf"
    font = ImageFont.truetype(str(font_file), 42) if font_file.exists() else ImageFont.load_default(42)
    image = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    line_height = 58
    bottom = HEIGHT - 70
    top = bottom - line_height * len(rows)
    widest = max(draw.textlength(row, font=font) for row in rows)
    draw.rectangle([(WIDTH - widest) / 2 - 28, top - 12, (WIDTH + widest) / 2 + 28, bottom + 10], fill=(0, 0, 0, 190))
    for index, row in enumerate(rows):
        draw.text(((WIDTH - draw.textlength(row, font=font)) / 2, top + index * line_height), row, font=font, fill=(255, 255, 255, 255))
    image.save(target)


def stamp(seconds):
    millis = round(seconds * 1000)
    return f"{millis // 3600000:02d}:{millis // 60000 % 60:02d}:{millis // 1000 % 60:02d},{millis % 1000:03d}"


def build():
    timeline = json.loads((TAKES / "timeline.json").read_text())["scenes"]
    assert [scene["id"] for scene in timeline] == SCENES, "timeline.json must list every scene once, in script order"
    words = narration()
    parts = OUT / "parts"
    parts.mkdir(parents=True, exist_ok=True)
    fit = f"scale={WIDTH}:{HEIGHT}:force_original_aspect_ratio=decrease,pad={WIDTH}:{HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=0xf7f6f1,setsar=1,fps={FPS}"
    at, srt, report, listing = 0.0, [], [], []
    for scene in timeline:
        name = scene["id"]
        voice = TAKES / "voice" / f"{name}.wav"
        spoken = duration(voice)
        length = LEAD + spoken + TAIL
        if "card" in scene:
            picture = ["-loop", "1", "-framerate", str(FPS), "-i", str(HERE / "cards" / f"{scene['card']}.png")]
            chain = fit
        else:
            clip = scene["out"] - scene["in"]
            length = max(length, clip)
            picture = ["-ss", f"{scene['in']:.3f}", "-t", f"{clip:.3f}", "-i", str(TAKES / scene["clip"])]
            crop = "crop={2}:{3}:{0}:{1},".format(*scene["crop"]) if "crop" in scene else ""
            chain = f"{crop}{fit},tpad=stop_mode=clone:stop_duration={max(0.0, length - clip) + 1:.3f}"
        length = math.ceil(length * FPS - 1e-6) / FPS  # whole frames, so that the joined video and the cue times agree
        scene_cues = cues(words[name], LEAD, spoken)
        inputs, overlays, last = [], [f"[0:v]{chain}[v0]"], "v0"
        for index, (begin, end, rows) in enumerate(scene_cues):
            png = parts / f"{name}-sub{index}.png"
            subtitle_png(rows, png)
            inputs += ["-i", str(png)]
            overlays.append(f"[{last}][{index + 2}:v]overlay=enable='between(t,{begin:.3f},{end:.3f})'[v{index + 1}]")
            last = f"v{index + 1}"
            srt.append((at + begin, at + end, rows))
        audio = f"[1:a]aresample={RATE},adelay={round(LEAD * 1000)}:all=1,apad[a]"
        part = parts / f"{name}.mp4"
        run(["ffmpeg", "-y", "-hide_banner", *picture, "-i", str(voice), *inputs, "-filter_complex", ";".join(overlays + [audio]),
             "-map", f"[{last}]", "-map", "[a]", "-t", f"{length:.3f}", "-r", str(FPS), "-c:v", "libx264", "-preset", "medium", "-crf", "18",
             "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-ar", str(RATE), "-ac", "2", str(part)])
        listing.append(f"file '{part}'")
        report.append({"id": name, "start": round(at, 2), "end": round(at + length, 2), "voice_seconds": round(spoken, 2),
                       "kind": "card" if "card" in scene else "screen recording, recorded speed"})
        at += length
    (parts / "join.txt").write_text("\n".join(listing) + "\n")
    video = OUT / "proof-of-call-demo.mp4"
    run(["ffmpeg", "-y", "-hide_banner", "-f", "concat", "-safe", "0", "-i", str(parts / "join.txt"), "-c", "copy", "-movflags", "+faststart", str(video)])
    (OUT / "subtitles-en.srt").write_text("".join(f"{i}\n{stamp(a)} --> {stamp(b)}\n" + "\n".join(rows) + "\n\n" for i, (a, b, rows) in enumerate(srt, 1)))
    total = duration(video)
    qa = {"human_voice": True, "synthetic_voice": False, "speed_modified": False, "duration_seconds": round(total, 2),
          "within_2_to_4_minutes": 120 <= total <= 240, "resolution": f"{WIDTH}x{HEIGHT}", "scenes": report}
    (OUT / "qa.json").write_text(json.dumps(qa, indent=2) + "\n")
    print(f"{video}  {total:.1f} s  ({int(total // 60)}:{int(total % 60):02d})  within 2–4 minutes: {qa['within_2_to_4_minutes']}")


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "split":
        split(sys.argv[2:])
    elif len(sys.argv) == 2 and sys.argv[1] == "build":
        build()
    else:
        sys.exit(__doc__)
