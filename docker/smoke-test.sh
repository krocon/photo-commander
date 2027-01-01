#!/bin/sh
# Checks a Photo Commander image the way a NAS uses it (docs/server.md): start as root with
# PUID/PGID 99:100, read-only photos, a mapped /config – then scan, thumbnail, large photo,
# download, the guard, a restart with the cache, a quick stop, the password.
# Used by the Docker workflow and by hand:
#
#   docker build -t photo-commander:dev . && docker/smoke-test.sh photo-commander:dev
#
# Needs docker and curl; the test photos are in this file. Leaves nothing behind.
set -eu
umask 022

IMAGE="${1:-photo-commander:dev}"
PORT="${PC_TEST_PORT:-18082}"
NAME="pc-smoke-$$"
BASE="http://127.0.0.1:$PORT"
AUTH='anyone:s3cret pass'
WORK="$(mktemp -d)"

# 64 × 40 JPEG, EXIF orientation 6 (upright: 40 × 64), camera "Smoke Test", 14.07.2025 09:30
PORTRAIT='/9j/4QB4RXhpZgAASUkqAAgAAAADABABAgALAAAAMgAAABIBAwABAAAABgAAAGmHBAABAAAAPgAAAAAAAABTbW9rZSBUZXN0AAACACeIAwABAAAAZAAAAAOQAgAUAAAAXAAAAAAAAAAyMDI1OjA3OjE0IDA5OjMwOjAwAP/gABBKRklGAAECAAABAAEAAP/AABEIACgAQAMBEQACEQEDEQH/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//xAAfAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgv/xAC1EAACAQMDAgQDBQUEBAAAAX0BAgMABBEFEiExQQYTUWEHInEUMoGRoQgjQrHBFVLR8CQzYnKCCQoWFxgZGiUmJygpKjQ1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4eLj5OXm5+jp6vHy8/T19vf4+fr/xAAfAQADAQEBAQEBAQEBAAAAAAAAAQIDBAUGBwgJCgv/xAC1EQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/AM6vMPqQoAKACgCvX258GFABQAUAWK+IPvAoAKACgCvX258GFABQAUAWK+IPvAoAKACgCvX258GFABQAUAWK+IPvAoAKACgCvX258GFABQAUAWK+IPvAoAKACgCvX258GFABQAUAf//Z'
# 2400 × 1600 PNG in one colour
LARGE='iVBORw0KGgoAAAANSUhEUgAACWAAAAZAAQMAAADHZ+vyAAAABlBMVEUoWqD///9x7tbpAAAB6klEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADgxwBZqQABqnQbYwAAAABJRU5ErkJggg=='

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  # on Linux /config belongs to 99:100 now: only root in a container can empty it
  docker run --rm --user 0 --entrypoint sh -v "$WORK/config:/config" "$IMAGE" \
    -c 'find /config -mindepth 1 -delete' >/dev/null 2>&1 || true
  rm -rf "$WORK" 2>/dev/null || true
}
trap cleanup EXIT

fail() {
  echo "FAILED: $*" >&2
  echo "--- container log" >&2
  docker logs "$NAME" 2>&1 | tail -30 >&2 || true
  exit 1
}
step() { echo "· $*"; }

# A command of the app, sent as our own pages send it. $1 = command, $2 = JSON arguments.
api() {
  curl -sS --max-time 60 -u "$AUTH" -X POST "$BASE/api/$1" \
    -H 'content-type: application/json' -H 'x-pc-request: 1' -d "$2"
}
status() { curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$@"; }
# $1 = path below the server, $2 = file for the answer; prints "<status> <content type>"
fetch() {
  curl -s -o "$2" -w '%{http_code} %{content_type}' --max-time 60 -u "$AUTH" "$BASE$1"
}
wait_for_server() {
  i=0
  until [ "$(status "$BASE/api/health")" = "200" ]; do
    i=$((i + 1))
    [ "$i" -lt 60 ] || fail "the server does not answer on $BASE"
    sleep 0.5
  done
}
# "<width> <height>" from the frame header of a JPEG
jpeg_size() {
  hex="$(head -c 8192 "$1" | od -An -v -tx1 | tr -s ' \n' '  ' |
    sed -n 's/.* ff c[02] 00 .. 08 \(..\) \(..\) \(..\) \(..\) .*/\3\4 \1\2/p')"
  [ -n "$hex" ] || return 0
  echo "$((0x${hex% *})) $((0x${hex#* }))"
}
# the id of the photo whose name begins with $2, from the event stream $1
photo_id() {
  echo "$1" | grep -o '"id":"[0-9a-f]\{16\}"[^}]*"name":"[^"]*"' | grep "\"name\":\"$2" |
    head -1 | cut -d '"' -f 4
}
# everything about the photo folder: names, owners, sizes, times, links, content
snapshot() {
  (cd "$WORK/photos" && find . -exec ls -ld {} + && find . -type f -exec cksum {} +) | LC_ALL=C sort
}
# $1 = command, $2 = path: the server must answer with an error
refused() {
  api "$1" "{\"path\":\"$2\",\"recursive\":true}" | grep -q '"code":"' || fail "$1 $2 got an answer"
}

mkdir -p "$WORK/photos/Sommer 2025/Grüße 🏔" "$WORK/config"
echo "$PORTRAIT" | base64 -d > "$WORK/photos/Bergsee 01.jpg"
echo "$LARGE" | base64 -d > "$WORK/photos/Sommer 2025/Grüße 🏔/Panorama #1 100%.png"
head -c 300 "$WORK/photos/Bergsee 01.jpg" > "$WORK/photos/Kaputt.jpg"
echo 'no photo' > "$WORK/photos/notes.txt"
# writable for everybody: that the server writes nothing must not depend on missing rights
chmod -R a+rwX "$WORK/photos"
# a photo the server can read, but outside the photo folder – and links that lead to it
cp "$WORK/photos/Bergsee 01.jpg" "$WORK/config/Outside.jpg"
ln -s /config/Outside.jpg "$WORK/photos/Leak.jpg"
ln -s /config "$WORK/photos/leakdir"
before="$(snapshot)"

step "version"
docker run --rm "$IMAGE" --version | grep -qi "photo commander" || fail "--version"

step "start with the defaults of the image, photos read-only"
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:8080" \
  -v "$WORK/photos:/photos:ro" -v "$WORK/config:/config" "$IMAGE" >/dev/null
wait_for_server
docker exec "$NAME" /usr/local/bin/photo-commander-server --healthcheck || fail "--healthcheck"

step "runs as 99:100, without any rights of root"
proc="$(docker exec "$NAME" cat /proc/1/status | tr -s '\t ' ' ')"
echo "$proc" | grep -q '^Uid: 99 99 99 99' || fail "user: $(echo "$proc" | grep '^Uid')"
echo "$proc" | grep -q '^Gid: 100 100 100 100' || fail "group: $(echo "$proc" | grep '^Gid')"
echo "$proc" | grep -q '^CapEff: 0*$' || fail "capabilities: $(echo "$proc" | grep '^CapEff')"
echo "$proc" | grep -q '^NoNewPrivs: 1' || fail "new privileges are possible"
if docker exec --user 0 "$NAME" touch /photos/written 2>/dev/null; then fail "/photos can be written"; fi

step "the page, its policy, packed files"
[ "$(status "$BASE/")" = "200" ] || fail "no frontend"
curl -sI "$BASE/" | grep -qi "^content-security-policy: default-src 'self'" || fail "no CSP"
js="$(curl -s "$BASE/" | sed -n 's/.*src="\/\{0,1\}\([^"]*\.js\)".*/\1/p' | head -1)"
[ -n "$js" ] || fail "no script in the page"
curl -sI -H 'accept-encoding: gzip' "$BASE/$js" | grep -qi '^content-encoding: gzip' ||
  fail "$js is not sent packed"

step "library and folder tree"
root="$(api load_library '{}' | sed -n 's/.*"roots":\[{"path":"\([^"]*\)".*/\1/p')"
[ "$root" = "/photos" ] || fail "load_library: root \"$root\""
api list_folders "{\"path\":\"$root\"}" | grep -q '"name":"Sommer 2025"' || fail "list_folders"

step "scan: the events of the request, until the scan lets go"
scan="$(api open_folder "{\"path\":\"$root\",\"recursive\":true}")"
echo "$scan" | grep -q '^event: result' || fail "open_folder has no result: $scan"
echo "$scan" | grep -q '^event: end' || fail "the scan stream did not end"
echo "$scan" | grep -q '"kind":"done"' || fail "the scan is not done"
scan_id="$(echo "$scan" | sed -n 's/.*"scanId":"\([0-9a-f]\{16\}\)".*/\1/p' | head -1)"
portrait="$(photo_id "$scan" 'Bergsee')"
large="$(photo_id "$scan" 'Panorama')"
broken="$(photo_id "$scan" 'Kaputt')"
[ -n "$scan_id" ] && [ -n "$portrait" ] && [ -n "$large" ] && [ -n "$broken" ] ||
  fail "photos are missing: $scan"
if echo "$scan" | grep -q 'notes\.txt'; then fail "a text file was listed"; fi

step "thumbnail: a JPEG, turned upright by its EXIF orientation"
got="$(fetch "/thumb/$scan_id.$portrait.256" "$WORK/thumb.jpg")"
[ "$got" = "200 image/jpeg" ] || fail "thumbnail: $got"
[ "$(jpeg_size "$WORK/thumb.jpg")" = "40 64" ] || fail "thumbnail: size $(jpeg_size "$WORK/thumb.jpg"), not 40 64"
got="$(fetch "/thumb/$scan_id.$large.512" "$WORK/thumb.jpg")"
[ "$got" = "200 image/jpeg" ] || fail "thumbnail of the large photo: $got"
size="$(jpeg_size "$WORK/thumb.jpg")"
[ "${size% *}" = "512" ] || fail "thumbnail of the large photo: size $size"

step "large photo: scaled for the window, the original at full size"
got="$(fetch "/photo/$scan_id.$large.1600" "$WORK/photo.jpg")"
[ "$got" = "200 image/jpeg" ] || fail "large photo: $got"
size="$(jpeg_size "$WORK/photo.jpg")"
[ "${size% *}" = "1600" ] || fail "large photo: size $size"
got="$(fetch "/photo/$scan_id.$large.0" "$WORK/photo.png")"
[ "$got" = "200 image/png" ] || fail "original: $got"
cmp -s "$WORK/photo.png" "$WORK/photos/Sommer 2025/Grüße 🏔/Panorama #1 100%.png" ||
  fail "the original is not the file"

step "photo details"
info="$(api photo_info "{\"scanId\":\"$scan_id\",\"photoId\":\"$portrait\"}")"
echo "$info" | grep -q 'Smoke Test' || fail "photo_info: $info"

step "portrait mask detection (read-only, zero-click autoFace)"
detect="$(api detect_portrait_masks "{\"request\":{\"scanId\":\"$scan_id\",\"photoId\":\"$portrait\",\"target\":\"teeth\"}}")"
echo "$detect" | grep -q '"method":"autoFace"' || fail "detect_portrait_masks: $detect"

step "download"
curl -s -D "$WORK/headers" -o "$WORK/download" "$BASE/download/$scan_id.$portrait"
cmp -s "$WORK/download" "$WORK/photos/Bergsee 01.jpg" || fail "the download is not the file"
grep -qi '^content-disposition: attachment' "$WORK/headers" || fail "the download is no attachment"
grep -qi '^x-content-type-options: nosniff' "$WORK/headers" || fail "nosniff is missing"

step "a broken photo and unknown ids: an error, the server goes on"
case "$(fetch "/thumb/$scan_id.$broken.256" "$WORK/none")" in
  415* | 422*) ;;
  *) fail "the broken photo got an answer" ;;
esac
[ "$(status "$BASE/thumb/$scan_id.0000000000000000.256")" = "404" ] || fail "an unknown photo"
[ "$(status "$BASE/download/0000000000000000.$portrait")" = "404" ] || fail "an unknown scan"
[ "$(status "$BASE/api/health")" = "200" ] || fail "the server is gone"

step "no way out of /photos: paths and links"
for path in /etc /config /; do
  api list_folders "{\"path\":\"$path\"}" | grep -q '"code":"outside_library"' ||
    fail "list_folders $path is not refused"
  refused open_folder "$path"
done
for path in /photos/../config /photos/leakdir "/photos/Sommer 2025/../../etc"; do
  refused list_folders "$path"
  refused open_folder "$path"
done
if echo "$scan" | grep -qE 'Leak|leakdir|Outside'; then fail "a link out of /photos was followed"; fi
for path in /../../etc/passwd /%2e%2e/%2e%2e/etc/passwd /..%2f..%2fetc%2fpasswd \
  /thumb/../../etc/passwd /photo/..%2f..%2f..%2fetc%2fpasswd /download/..%2f..%2f..%2fetc%2fpasswd \
  /download/%2fetc%2fpasswd; do
  if curl -s --path-as-is --max-time 20 "$BASE$path" | grep -q 'root:'; then
    fail "$path hands out /etc/passwd"
  fi
done

step "the guard: foreign host names and foreign pages are refused"
[ "$(status -H 'Host: evil.example.com' "$BASE/")" = "403" ] || fail "a foreign Host got an answer"
[ "$(status -X POST -H 'content-type: application/json' -d '{}' "$BASE/api/load_library")" = "403" ] ||
  fail "a command without our header got an answer"
[ "$(status -H 'sec-fetch-site: cross-site' "$BASE/thumb/$scan_id.$portrait.256")" = "403" ] ||
  fail "a foreign page got a thumbnail"

step "client proofing is disabled by default (404)"
[ "$(status "$BASE/proofing")" = "404" ] || fail "/proofing did not return 404 by default"
[ "$(status "$BASE/api/proofing/galleries")" = "404" ] || fail "/api/proofing/galleries did not return 404 by default"

step "restart: the cache is still there, the ids are the same"
files="$(docker exec "$NAME" find /config/cache -type f | wc -l)"
[ "$files" -gt 0 ] || fail "nothing was cached below /config/cache"
# asked as 99: Docker Desktop shows the files of a mapped folder as those of whoever asks
owners="$(docker exec --user 99:100 "$NAME" find /config/cache ! -user 99 | wc -l)"
[ "$owners" -eq 0 ] || fail "the cache does not belong to 99"
docker restart -t 10 "$NAME" >/dev/null
wait_for_server
again="$(api open_folder "{\"path\":\"$root\",\"recursive\":true}")"
echo "$again" | grep -q '"kind":"cached"' || fail "the list does not come from the cache"
echo "$again" | grep -q "\"scanId\":\"$scan_id\"" || fail "the scan has another id after a restart"
[ "$(photo_id "$again" 'Panorama')" = "$large" ] || fail "the photo has another id after a restart"
[ "$(fetch "/thumb/$scan_id.$large.512" "$WORK/again.jpg")" = "200 image/jpeg" ] ||
  fail "no thumbnail after a restart"
cmp -s "$WORK/thumb.jpg" "$WORK/again.jpg" || fail "the thumbnail is another one after a restart"

step "no file names in the log"
if docker logs "$NAME" 2>&1 | grep -qE 'Bergsee|Panorama|Kaputt|Sommer'; then fail "the log names photos"; fi

step "stop"
start="$(date +%s)"
docker stop -t 20 "$NAME" >/dev/null
took=$(($(date +%s) - start))
[ "$took" -le 5 ] || fail "stopping took $took s"
[ "$(docker inspect -f '{{.State.ExitCode}}' "$NAME")" = "0" ] || fail "exit code after stop"
docker rm -f "$NAME" >/dev/null

# this time /photos could be written
step "with a password, /photos mounted writable"
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:8080" -e PC_PASSWORD="${AUTH#*:}" \
  -v "$WORK/photos:/photos" "$IMAGE" >/dev/null
wait_for_server
[ "$(status "$BASE/")" = "401" ] || fail "the page without a password"
[ "$(status "$BASE/thumb/$scan_id.$portrait.256")" = "401" ] || fail "a thumbnail without a password"
[ "$(status -u 'anyone:wrong' "$BASE/")" = "401" ] || fail "a wrong password"
[ "$(status -u "$AUTH" "$BASE/")" = "200" ] || fail "the right password"
[ "$(status "$BASE/api/health")" = "200" ] || fail "the health check needs no password"
api open_folder "{\"path\":\"$root\",\"recursive\":true}" | grep -q '^event: end' || fail "scan with a password"
for url in "thumb/$scan_id.$portrait.256" "photo/$scan_id.$large.1600" "download/$scan_id.$large"; do
  case "$(fetch "/$url" "$WORK/none")" in
    200*) ;;
    *) fail "$url with a password" ;;
  esac
done

step "the photo folder is unchanged"
[ "$before" = "$(snapshot)" ] || fail "the photo folder changed"

step "settings inside the photo folder: no start, no change of owner"
docker rm -f "$NAME" >/dev/null
if docker run --rm --name "$NAME" -e PC_CONFIG_DIR=/photos/config \
  -v "$WORK/photos:/photos" "$IMAGE" >"$WORK/none" 2>&1; then
  fail "started with its settings inside /photos"
fi
grep -q 'overlap' "$WORK/none" || fail "no reason given: $(cat "$WORK/none")"
[ "$before" = "$(snapshot)" ] || fail "the photo folder changed"

echo "ok: $IMAGE"
