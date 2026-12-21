"""SnakeNews content store: the snakenews/ prefix of the site's R2 bucket.

The bucket ("philipmassouh", Western North America) and its API token are
defined in infra/alchemy.run.ts. Keys below are relative to snakenews/; the
page reads them through Caddy at /snakenews/content/:
    index.json              the story list the page loads (build.py)
    seen.json               source URLs already covered or rejected
    articles/<slug>.json    one story
    audio/<slug>.mp3        its narration

Credentials come from the environment (locally, .env.local at the repo root,
written by `bun run env` in infra/): R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and
R2_SECRET_ACCESS_KEY. R2_BUCKET overrides the bucket name.
"""
import json
import os
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parent.parent / ".env.local")

import boto3  # noqa: E402
from botocore.exceptions import ClientError  # noqa: E402

BUCKET = os.environ.get("R2_BUCKET", "philipmassouh")
PREFIX = "snakenews/"

_client = None


def client():
    global _client
    if _client is None:
        _client = boto3.client(
            "s3",
            endpoint_url=f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com",
            aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
            aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
            region_name="auto",
        )
    return _client


def exists(key):
    try:
        client().head_object(Bucket=BUCKET, Key=PREFIX + key)
        return True
    except ClientError as e:
        if e.response["Error"]["Code"] in ("404", "NoSuchKey", "NotFound"):
            return False
        raise


def get_json(key, default=None):
    try:
        body = client().get_object(Bucket=BUCKET, Key=PREFIX + key)["Body"].read()
    except ClientError as e:
        if e.response["Error"]["Code"] in ("404", "NoSuchKey") and default is not None:
            return default
        raise
    return json.loads(body)


def put_json(key, data, cache="no-cache"):
    client().put_object(
        Bucket=BUCKET, Key=PREFIX + key, Body=(json.dumps(data, indent=1) + "\n").encode(),
        ContentType="application/json", CacheControl=cache,
    )


def put_file(key, path, content_type, cache="public, max-age=31536000, immutable"):
    with open(path, "rb") as f:
        client().put_object(Bucket=BUCKET, Key=PREFIX + key, Body=f, ContentType=content_type, CacheControl=cache)


def keys(prefix):
    pages = client().get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=PREFIX + prefix)
    return [obj["Key"].removeprefix(PREFIX) for page in pages for obj in page.get("Contents", [])]
