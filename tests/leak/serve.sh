#!/bin/sh
# Starts a stand-in for a GitHub host on port 443 and waits until it answers.
# serve.sh <folder with cert.pem> <url to try> <script> [arguments]
set -u
d=$1 url=$2
shift 2
for try in 1 2 3; do
  sudo nohup "$(command -v bun)" "$@" > "$d/stub.log" 2>&1 < /dev/null &
  for i in $(seq 1 20); do
    curl -sf --max-time 5 --cacert "$d/cert.pem" -o /dev/null "$url" && exit 0
    sleep 0.5
  done
  echo "The stand-in server did not answer (try $try). Its log:"
  cat "$d/stub.log"
  curl -sS --max-time 5 --cacert "$d/cert.pem" -o /dev/null "$url"
  sudo pkill -f "[b]un $1"
  sleep 1
done
exit 1
