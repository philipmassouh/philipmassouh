#!/usr/bin/env python3
"""Narrate SnakeNews articles in Philip's cloned ElevenLabs voice.

Reads articles/<slug>.json from R2 ("headline", "summary", "body" with
paragraphs split by blank lines) and uploads its narration to audio/<slug>.mp3.
Articles that already have audio are skipped unless --force is given.

    .venv/bin/pip install -r snakenews/requirements.txt
    .venv/bin/python snakenews/narrate.py            # every article missing audio
    .venv/bin/python snakenews/narrate.py welcome    # just one slug

The SDK reads ELEVENLABS_API_KEY from the environment; locally it's loaded
from .env.local at the repo root.
"""
import argparse
import os
import sys
import tempfile
from pathlib import Path

from dotenv import load_dotenv

HERE = Path(__file__).resolve().parent

# Must run before importing elevenlabs: the client reads ELEVENLABS_API_KEY
# from the environment at import time.
load_dotenv(HERE.parent / ".env.local")

from elevenlabs import ElevenLabs, VoiceSettings  # noqa: E402

import build  # noqa: E402
import storage  # noqa: E402

VOICE_ID = os.environ.get("SNAKENEWS_VOICE_ID", "fV7pNBVqy6h7C4RgTFUL")  # "Philip" clone
MODEL_ID = "eleven_v4"
# A little less stable than a straight newsreader, for the drama.
VOICE_SETTINGS = VoiceSettings(stability=0.6, similarity_boost=0.8)
# Long articles are narrated a few paragraphs at a time; request stitching
# (previous_text / next_text) keeps the joins from popping or changing tone.
CHUNK_CHARS = 2500


def script_for(article):
    parts = [article["headline"] + ".", article["summary"]]
    parts += [p.strip() for p in article["body"].split("\n\n") if p.strip()]
    return parts


def chunk(paragraphs):
    chunks, current = [], ""
    for p in paragraphs:
        if current and len(current) + len(p) + 2 > CHUNK_CHARS:
            chunks.append(current)
            current = p
        else:
            current = f"{current}\n\n{p}" if current else p
    if current:
        chunks.append(current)
    return chunks


def synthesize(client, article, out_path):
    """Write the article's narration to out_path as one MP3."""
    chunks = chunk(script_for(article))
    with open(out_path, "wb") as f:
        for i, text in enumerate(chunks):
            audio = client.text_to_speech.convert(
                text=text,
                voice_id=VOICE_ID,
                model_id=MODEL_ID,
                voice_settings=VOICE_SETTINGS,
                output_format="mp3_44100_128",
                apply_text_normalization="on",
                previous_text=chunks[i - 1] if i > 0 else None,
                next_text=chunks[i + 1] if i + 1 < len(chunks) else None,
            )
            for piece in audio:
                f.write(piece)
    return len(chunks)


def narrate(client, slug, article=None, force=False):
    """Narrate one article and upload it to audio/<slug>.mp3. True if uploaded."""
    key = f"audio/{slug}.mp3"
    if not force and storage.exists(key):
        print(f"skip {slug} (audio exists)")
        return False
    article = article or storage.get_json(f"articles/{slug}.json")
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / f"{slug}.mp3"
        parts = synthesize(client, article, path)
        # A re-narration overwrites the same URL, so don't let browsers keep it for a year.
        cache = "no-cache" if force else "public, max-age=31536000, immutable"
        storage.put_file(key, path, "audio/mpeg", cache=cache)
    print(f"uploaded {key} ({parts} part(s))")
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("slugs", nargs="*", help="articles to narrate (default: all)")
    parser.add_argument("--force", action="store_true", help="re-narrate existing audio")
    args = parser.parse_args()

    slugs = args.slugs or [k.removeprefix("articles/").removesuffix(".json")
                           for k in storage.keys("articles/")]
    if not slugs:
        sys.exit("no articles in the bucket")
    client = ElevenLabs()
    for slug in slugs:
        if narrate(client, slug, force=args.force):
            build.set_audio(slug)


if __name__ == "__main__":
    main()
