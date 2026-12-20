#!/bin/bash
# Publishes the latest commit. bootstrap.sh installs this as root-owned
# /usr/local/bin/site-deploy, so changes here need a provision.sh re-run.
set -euo pipefail

SITE=/srv/site
WWW=/var/www/philipmassouh.com/html

# Reset rather than pull, so a rewritten main (history purge) still deploys.
git -C "$SITE" fetch origin
git -C "$SITE" reset --hard "@{upstream}"
rsync -a --delete --exclude '.*' --exclude src --exclude build.py "$SITE/hrrr/" "$WWW/hrrr/"
# The viewer only; its data comes from /srv/hrrr (see the Caddyfile), and the
# pipeline runs from $SITE (hrrr-restart.path restarts it on change).
rsync -a --delete --exclude '.*' "$SITE/hrrr-next/public/" "$WWW/hrrr-next/"
rsync -a --delete --exclude '.*' "$SITE/food/" "$WWW/food/"
rsync -a --delete --exclude '.*' "$SITE/donna/" "$WWW/donna/"
rsync -a --delete --exclude '.*' --exclude src "$SITE/texture/" "$WWW/texture/"
# The tabs API (server.py) runs from $SITE; tabs-restart.path restarts it on change.
rsync -a --delete --exclude '.*' --exclude '*.py' "$SITE/tabs/" "$WWW/tabs/"
rsync -a --delete --exclude '.*' --exclude '*.py' --exclude requirements.txt "$SITE/snakenews/" "$WWW/snakenews/"
cp "$SITE/index.html" "$WWW/index.html"
