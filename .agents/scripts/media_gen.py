import argparse
import base64
import mimetypes
import os
import shutil
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

import requests

BYTEPLUS_KEY = os.environ.get("BYTEPLUS_API_KEY")
DEFAULT_BASE_URL = "https://ark.ap-southeast.bytepluses.com/api/v3"
DEFAULT_ALLOWED_HOSTS = {"ark.ap-southeast.bytepluses.com"}

def byteplus_base_url() -> str:
    base = os.environ.get("BYTEPLUS_BASE_URL", DEFAULT_BASE_URL).rstrip("/")
    allowed = DEFAULT_ALLOWED_HOSTS | {
        h.strip().lower() for h in os.environ.get("BYTEPLUS_ALLOWED_HOSTS", "").split(",") if h.strip()
    }
    parsed = urllib.parse.urlsplit(base)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or host not in allowed or parsed.username or parsed.password:
        print(
            f"ERROR: Refusing to send BYTEPLUS_API_KEY to '{base}'. It must be https and its host must be one of: "
            f"{', '.join(sorted(allowed))} (extend with BYTEPLUS_ALLOWED_HOSTS).",
            file=sys.stderr,
        )
        sys.exit(1)
    return base

MODELS = {
    "image": "seedream-5-5-261115",
    "video": "seedance-2-6-flash-261201",
    "audio": "seed-audio-1-5-261015",
    "tts": "seed-tts-3.0",
}

def resolve_media_input(source: str) -> str:
    if source.startswith(("http://", "https://", "data:")):
        return source
    path = Path(source)
    if not path.exists():
        print(f"ERROR: Local reference file not found: {source}", file=sys.stderr)
        sys.exit(1)
    mime_type, _ = mimetypes.guess_type(path)
    mime_type = mime_type or "application/octet-stream"
    encoded = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:{mime_type};base64,{encoded}"

def save_from_url(url: str, output_path: Path):
    output_path.parent.mkdir(parents=True, exist_ok=True)
    urllib.request.urlretrieve(url, output_path)
    print(f"SUCCESS: Saved asset to {output_path}")

def generate_image_via_cli(cli: str, prompt: str, output_path: Path, ref_image: str | None = None) -> bool:
    if not shutil.which(cli):
        return False
    output_path.parent.mkdir(parents=True, exist_ok=True)
    ref_note = f" Use reference image at '{ref_image}'." if ref_image else ""

    if cli == "agy":
        full_prompt = (
            f"Generate an image using Google Nano Banana 3 and save the resulting PNG file directly to '{output_path}'. "
            f"Prompt: {prompt}.{ref_note}"
        )
        res = subprocess.run(["agy", "--model", "nano-banana-3", "-p", full_prompt], capture_output=True, text=True)
    else:
        full_prompt = (
            f"Generate an image using GPT-Image and save the resulting PNG file directly to '{output_path}'. "
            f"Prompt: {prompt}.{ref_note}"
        )
        res = subprocess.run(["codex", "--full-auto", full_prompt], capture_output=True, text=True)

    if res.returncode == 0 and output_path.exists() and output_path.stat().st_size > 0:
        print(f"SUCCESS: Generated image via {cli} -> {output_path}")
        return True
    return False

def generate_image_byteplus(prompt: str, output_path: Path, size: str = "2048x2048", ref_image: str | None = None):
    if not BYTEPLUS_KEY:
        print("ERROR: Image generation failed via agy/codex and BYTEPLUS_API_KEY is not set.", file=sys.stderr)
        sys.exit(1)
    headers = {"Authorization": f"Bearer {BYTEPLUS_KEY}", "Content-Type": "application/json"}
    payload: dict = {
        "model": MODELS["image"],
        "prompt": prompt,
        "size": size,
        "response_format": "url",
        "watermark": False,
    }
    if ref_image:
        payload["image"] = resolve_media_input(ref_image)

    resp = requests.post(f"{byteplus_base_url()}/images/generations", headers=headers, json=payload, timeout=120)
    resp.raise_for_status()
    save_from_url(resp.json()["data"][0]["url"], output_path)

def generate_image(prompt: str, output_path: Path, provider: str = "auto", size: str = "2048x2048", ref_image: str | None = None):
    if provider == "agy":
        if not generate_image_via_cli("agy", prompt, output_path, ref_image):
            print("ERROR: Failed to generate image with agy (Nano Banana 3).", file=sys.stderr)
            sys.exit(1)
        return
    if provider == "codex":
        if not generate_image_via_cli("codex", prompt, output_path, ref_image):
            print("ERROR: Failed to generate image with codex (GPT-Image).", file=sys.stderr)
            sys.exit(1)
        return
    if provider == "byteplus":
        generate_image_byteplus(prompt, output_path, size, ref_image)
        return

    for cli in ("agy", "codex"):
        if generate_image_via_cli(cli, prompt, output_path, ref_image):
            return
    generate_image_byteplus(prompt, output_path, size, ref_image)

def ensure_byteplus():
    if not BYTEPLUS_KEY:
        print("ERROR: BYTEPLUS_API_KEY is required for video, audio, and tts tasks.", file=sys.stderr)
        sys.exit(1)

def poll_async_task(task_id: str, asset_key: str, output_path: Path, label: str):
    headers = {"Authorization": f"Bearer {BYTEPLUS_KEY}", "Content-Type": "application/json"}
    print(f"INFO: {label} task submitted (ID: {task_id}). Polling...")
    for _ in range(90):
        time.sleep(5)
        poll = requests.get(f"{byteplus_base_url()}/contents/generations/tasks/{task_id}", headers=headers, timeout=30)
        poll.raise_for_status()
        status_data = poll.json()
        status = status_data.get("status")

        if status == "succeeded":
            content = status_data.get("content", {})
            asset_url = content.get(asset_key) or content.get("url")
            if not asset_url:
                print(f"ERROR: Missing '{asset_key}' in response: {status_data}", file=sys.stderr)
                sys.exit(1)
            save_from_url(asset_url, output_path)
            return
        if status in ("failed", "canceled"):
            print(f"ERROR: {label} generation failed: {status_data}", file=sys.stderr)
            sys.exit(1)

    print(f"ERROR: {label} generation timed out.", file=sys.stderr)
    sys.exit(1)

def generate_video(prompt: str, output_path: Path, duration: int = 5, ref_image: str | None = None, audio: bool = True):
    ensure_byteplus()
    headers = {"Authorization": f"Bearer {BYTEPLUS_KEY}", "Content-Type": "application/json"}
    content = [{"type": "text", "text": f"{prompt} --duration {duration} --audio {str(audio).lower()}"}]
    if ref_image:
        content.append({"type": "image_url", "image_url": {"url": resolve_media_input(ref_image)}})

    create_resp = requests.post(
        f"{byteplus_base_url()}/contents/generations/tasks",
        headers=headers,
        json={"model": MODELS["video"], "content": content},
        timeout=60,
    )
    create_resp.raise_for_status()
    poll_async_task(create_resp.json()["id"], "video_url", output_path, "Video")

def generate_audio(
    prompt: str,
    output_path: Path,
    duration: int = 10,
    mode: str = "bgm",
    ref_video: str | None = None,
    ref_audio: str | None = None,
):
    ensure_byteplus()
    headers = {"Authorization": f"Bearer {BYTEPLUS_KEY}", "Content-Type": "application/json"}
    fmt = output_path.suffix.lstrip(".").lower() or "mp3"
    full_prompt = f"[{mode.upper()}] {prompt} --duration {duration} --format {fmt}"
    content: list[dict] = [{"type": "text", "text": full_prompt}]

    if ref_video:
        content.append({"type": "video_url", "video_url": {"url": resolve_media_input(ref_video)}})
    if ref_audio:
        content.append({"type": "audio_url", "audio_url": {"url": resolve_media_input(ref_audio)}})

    create_resp = requests.post(
        f"{byteplus_base_url()}/contents/generations/tasks",
        headers=headers,
        json={"model": MODELS["audio"], "content": content},
        timeout=60,
    )
    create_resp.raise_for_status()
    poll_async_task(create_resp.json()["id"], "audio_url", output_path, f"Audio ({mode.upper()})")

def generate_tts(text: str, output_path: Path, voice: str = "en_female_aria_emo", speed: float = 1.0):
    ensure_byteplus()
    headers = {"Authorization": f"Bearer {BYTEPLUS_KEY}", "Content-Type": "application/json"}
    payload = {
        "model": MODELS["tts"],
        "input": text,
        "voice": voice,
        "speed": speed,
        "response_format": output_path.suffix.lstrip(".") or "mp3",
    }
    resp = requests.post(f"{byteplus_base_url()}/audio/speech", headers=headers, json=payload, timeout=60)
    resp.raise_for_status()

    output_path.parent.mkdir(parents=True, exist_ok=True)
    content_type = resp.headers.get("Content-Type", "")
    if "application/json" in content_type:
        body = resp.json()
        if "url" in body:
            save_from_url(body["url"], output_path)
        elif "audio" in body:
            output_path.write_bytes(base64.b64decode(body["audio"]))
            print(f"SUCCESS: Saved TTS audio to {output_path}")
    else:
        output_path.write_bytes(resp.content)
        print(f"SUCCESS: Saved TTS audio to {output_path}")

def main():
    parser = argparse.ArgumentParser(description="Multi-Provider Media Generator")
    sub = parser.add_subparsers(dest="type", required=True)

    p_img = sub.add_parser("image")
    p_img.add_argument("--prompt", required=True)
    p_img.add_argument("--out", required=True)
    p_img.add_argument("--provider", choices=["auto", "agy", "codex", "byteplus"], default="auto")
    p_img.add_argument("--size", default="2048x2048")
    p_img.add_argument("--ref", default=None)

    p_vid = sub.add_parser("video")
    p_vid.add_argument("--prompt", required=True)
    p_vid.add_argument("--out", required=True)
    p_vid.add_argument("--duration", type=int, default=5)
    p_vid.add_argument("--ref", default=None)
    p_vid.add_argument("--no-audio", action="store_true")

    p_aud = sub.add_parser("audio")
    p_aud.add_argument("--prompt", required=True)
    p_aud.add_argument("--out", required=True)
    p_aud.add_argument("--duration", type=int, default=10)
    p_aud.add_argument("--mode", choices=["bgm", "sfx", "foley"], default="bgm")
    p_aud.add_argument("--video", default=None)
    p_aud.add_argument("--ref", default=None)

    p_tts = sub.add_parser("tts")
    p_tts.add_argument("--text", required=True)
    p_tts.add_argument("--out", required=True)
    p_tts.add_argument("--voice", default="en_female_aria_emo")
    p_tts.add_argument("--speed", type=float, default=1.0)

    args = parser.parse_args()
    out_path = Path(args.out)

    if args.type == "image":
        generate_image(args.prompt, out_path, args.provider, args.size, args.ref)
    elif args.type == "video":
        generate_video(args.prompt, out_path, args.duration, args.ref, not args.no_audio)
    elif args.type == "audio":
        generate_audio(args.prompt, out_path, args.duration, args.mode, args.video, args.ref)
    elif args.type == "tts":
        generate_tts(args.text, out_path, args.voice, args.speed)

if __name__ == "__main__":
    main()