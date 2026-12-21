#!/usr/bin/env python3
"""Maintain index.json in R2, the story list the page loads.

daily.py and narrate.py keep it current as they go. Run this by hand only to
rebuild it from scratch from every article and MP3 in the bucket:

    .venv/bin/python snakenews/build.py

Each article (articles/<slug>.json) has:
    headline, summary, body   the SnakeNews rewrite (body: paragraphs split by blank lines)
    date                      YYYY-MM-DD the incident was reported
    location                  e.g. "Maricopa County, AZ"
    source                    {"name": ..., "url": ...} of the original story (optional)
"""
import storage

FIELDS = ("headline", "summary", "date", "location")


def entry(slug, article, audio):
    missing = [f for f in FIELDS if not article.get(f)]
    if missing:
        raise ValueError(f"{slug}: missing {', '.join(missing)}")
    return {"slug": slug, **{f: article[f] for f in FIELDS},
            "audio": audio, "words": len(article.get("body", "").split())}


def save(items):
    items.sort(key=lambda a: (a["date"], a["slug"]), reverse=True)
    storage.put_json("index.json", items)


def upsert(*entries):
    """Add or replace entries in index.json, matched by slug."""
    slugs = {e["slug"] for e in entries}
    items = [i for i in storage.get_json("index.json", default=[]) if i["slug"] not in slugs]
    save(items + list(entries))


def set_audio(slug, audio=True):
    items = storage.get_json("index.json", default=[])
    for item in items:
        if item["slug"] == slug:
            item["audio"] = audio
    save(items)


def main():
    audio = {k.removeprefix("audio/").removesuffix(".mp3") for k in storage.keys("audio/")}
    items = []
    for key in storage.keys("articles/"):
        slug = key.removeprefix("articles/").removesuffix(".json")
        items.append(entry(slug, storage.get_json(key), slug in audio))
    save(items)
    print(f"indexed {len(items)} article(s)")


if __name__ == "__main__":
    main()
