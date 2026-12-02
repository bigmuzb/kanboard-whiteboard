#!/usr/bin/env bash
# Disposable real-Kanboard integration suite; never points at a live instance.
set -euo pipefail
cd "$(dirname "$0")/.."
name="kw-auth-test-$$"
cleanup() {
  docker rm -fv "$name" >/dev/null 2>&1 || true
  docker rm -fv "$name-whiteboard" >/dev/null 2>&1 || true
  docker image rm "$name-image" >/dev/null 2>&1 || true
  docker volume rm "$name-data" >/dev/null 2>&1 || true
  docker network rm "$name-net" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM
docker network create --label task=kanboard-whiteboard-auth "$name-net" >/dev/null
docker volume create --label task=kanboard-whiteboard-auth "$name-data" >/dev/null
docker run -d --name "$name" --label task=kanboard-whiteboard-auth \
  --network "$name-net" -p 127.0.0.1::80 \
  -v "$name-data:/var/www/app/data" kanboard/kanboard:v1.2.52 >/dev/null
port="$(docker port "$name" 80/tcp | cut -d: -f2)"
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$port/healthcheck.php" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS "http://127.0.0.1:$port/healthcheck.php" >/dev/null
docker exec "$name" php -r '
require "/var/www/app/app/common.php";
$container["dispatcher"]->dispatch(new Symfony\Contracts\EventDispatcher\Event, "app.bootstrap");
$m=$container["userModel"];
if (!$m->update(["id"=>1,"password"=>"SyntheticAdminPass!42"])) exit(1);
if (!$m->create(["username"=>"fixture-user","name"=>"Fixture User","password"=>"SyntheticUserPass!42","role"=>"app-user"])) exit(1);
if (!$m->create(["username"=>"fixture-disabled","name"=>"Fixture Disabled","password"=>"SyntheticDisabledPass!42","role"=>"app-user","is_active"=>0])) exit(1);
'
TEST_KANBOARD_KEY="$(docker exec "$name" php -r 'require "/var/www/app/app/common.php"; $container["dispatcher"]->dispatch(new Symfony\Contracts\EventDispatcher\Event, "app.bootstrap"); echo $container["configModel"]->get("api_token");')" \
TEST_KANBOARD_URL="http://127.0.0.1:$port/jsonrpc.php" node --test tests/login.test.js
key="$(docker exec "$name" php -r 'require "/var/www/app/app/common.php"; $container["dispatcher"]->dispatch(new Symfony\Contracts\EventDispatcher\Event, "app.bootstrap"); echo $container["configModel"]->get("api_token");')"
curl -fsS -u "jsonrpc:$key" -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","method":"createProject","id":1,"params":{"name":"Synthetic Board"}}' \
  "http://127.0.0.1:$port/jsonrpc.php" | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{if(!Number.isInteger(JSON.parse(s).result))process.exit(1)})'
TEST_KANBOARD_KEY="$key" TEST_KANBOARD_URL="http://127.0.0.1:$port/jsonrpc.php" node --test tests/browser.test.js
docker build -t "$name-image" . >/dev/null
docker run -d --name "$name-whiteboard" --label task=kanboard-whiteboard-auth \
  --network "$name-net" -p 127.0.0.1::3000 \
  -e KANBOARD_URL="http://$name:80/jsonrpc.php" -e KANBOARD_KEY="$key" "$name-image" >/dev/null
board_port="$(docker port "$name-whiteboard" 3000/tcp | cut -d: -f2)"
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$board_port/health" >/dev/null 2>&1; then break; fi
  sleep 1
done
curl -fsS "http://127.0.0.1:$board_port/health" | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{if(JSON.parse(s).ok!==true)process.exit(1)})'
printf 'Container image and HTTP health smoke passed.\n'
