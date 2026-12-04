#!/usr/bin/env bash
# Test de scripts/play-upload.sh contre un faux serveur Google (Python, local) : jeton par JWT RS256 signe avec une cle
# de test, sequence edition → envoi de l'AAB → canal → validation, promotion d'un versionCode, statut, refus des
# parametres invalides. Aucun secret reel, aucun acces reseau.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
S="$HERE/../play-upload.sh"
D="$(mktemp -d)"; trap 'rm -rf "$D"; [ -n "${SRV:-}" ] && kill "$SRV" 2>/dev/null || true' EXIT
fail=0; ok() { echo "ok   $1"; }; ko() { echo "FAIL $1"; fail=1; }

# --- compte de service factice (cle RSA de test generee ici, jamais reutilisee)
openssl genrsa -out "$D/key.pem" 2048 2>/dev/null
jq -n --arg email "ci-test@example.iam.gserviceaccount.com" --rawfile key "$D/key.pem" \
  '{type:"service_account", client_email:$email, private_key:$key}' > "$D/sa.json"
openssl rsa -in "$D/key.pem" -pubout -out "$D/pub.pem" 2>/dev/null

# --- faux serveur : journalise chaque requete (methode, chemin, en-tete Authorization, corps) dans $D/log.jsonl
cat > "$D/server.py" <<'PY'
import json, sys, http.server, base64, subprocess, os
LOG, PUB = sys.argv[1], sys.argv[2]
def b64url_decode(s): return base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _body(self):
        n = int(self.headers.get('Content-Length') or 0); return self.rfile.read(n) if n else b''
    def _send(self, code, obj):
        data = json.dumps(obj).encode(); self.send_response(code)
        self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(data)))
        self.end_headers(); self.wfile.write(data)
    def _log(self, body, extra=None):
        with open(LOG, 'a') as f:
            f.write(json.dumps({'m': self.command, 'p': self.path, 'auth': self.headers.get('Authorization', ''),
                                'ct': self.headers.get('Content-Type', ''), 'len': len(body),
                                'body': body[:4000].decode('utf-8', 'replace') if self.headers.get('Content-Type','').startswith('application/json') or self.path == '/token' else '',
                                **(extra or {})}) + '\n')
    def do_POST(self):
        body = self._body()
        if self.path == '/token':
            form = dict(p.split('=', 1) for p in body.decode().split('&'))
            from urllib.parse import unquote
            jwt = unquote(form.get('assertion', ''))
            h, c, s = jwt.split('.')
            claims = json.loads(b64url_decode(c))
            # verification de la signature RS256 avec la cle publique de test
            open('/tmp/_sig', 'wb').write(b64url_decode(s)); open('/tmp/_msg', 'wb').write((h + '.' + c).encode())
            r = subprocess.run(['openssl', 'dgst', '-sha256', '-verify', PUB, '-signature', '/tmp/_sig', '/tmp/_msg'], capture_output=True)
            self._log(body, {'claims': claims, 'sig_ok': r.returncode == 0, 'grant': unquote(form.get('grant_type', ''))})
            if r.returncode != 0: return self._send(401, {'error': 'invalid_grant'})
            return self._send(200, {'access_token': 'tok-test-123', 'expires_in': 3600})
        self._log(body)
        if self.headers.get('Authorization') != 'Bearer tok-test-123': return self._send(401, {'error': {'message': 'jeton'}})
        if self.path.endswith('/edits'): return self._send(200, {'id': 'edit-1'})
        if '/bundles?uploadType=media' in self.path:
            if body[:4] != b'AAB!': return self._send(400, {'error': {'message': 'corps inattendu'}})
            return self._send(200, {'versionCode': 5, 'sha256': 'x'})
        if self.path.endswith(':commit'): return self._send(200, {'id': 'edit-1'})
        return self._send(404, {'error': {'message': 'inconnu ' + self.path}})
    def do_PUT(self):
        body = self._body(); self._log(body)
        if '/tracks/' in self.path:
            if 'inconnu' in self.path: return self._send(404, {'error': {'message': 'Track not found'}})
            return self._send(200, json.loads(body))
        return self._send(404, {})
    def do_GET(self):
        self._log(b'')
        if self.path.endswith('/tracks'):
            return self._send(200, {'tracks': [{'track': 'internal', 'releases': [{'status': 'completed', 'versionCodes': ['4'], 'name': '2.7.2'}]}]})
        return self._send(404, {})
    def do_DELETE(self):
        self._log(b''); self.send_response(204); self.send_header('Content-Length', '0'); self.end_headers()
port = int(sys.argv[3]); http.server.HTTPServer(('127.0.0.1', port), H).serve_forever()
PY
PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')"
python3 "$D/server.py" "$D/log.jsonl" "$D/pub.pem" "$PORT" & SRV=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" 2>/dev/null && break; sleep 0.1; done
export PLAY_API_BASE="http://127.0.0.1:$PORT" PLAY_TOKEN_URL="http://127.0.0.1:$PORT/token" PLAY_SERVICE_ACCOUNT_JSON_FILE="$D/sa.json" PLAY_PACKAGE="global.cpay.app"
printf 'AAB!%s' "$(head -c 2000 /dev/zero | tr '\0' 'x')" > "$D/cpay-2.7.3.aab"
printf 'Sécurité renforcée : verrou, cache chiffré.\n' > "$D/notes.txt"
req() { jq -r "select(.m==\"$1\" and (.p|test(\"$2\"))) | $3" "$D/log.jsonl" | head -1; }

# --- upload : canal internal, statut completed, notes fr-FR
: > "$D/log.jsonl"
bash "$S" upload "$D/cpay-2.7.3.aab" --notes "$D/notes.txt" > "$D/out1" 2>&1 && ok "upload termine" || { ko "upload : $(cat "$D/out1")"; }
grep -q "versionCode 5 sur le canal internal (completed)" "$D/out1" && ok "upload : resume" || ko "upload : resume absent"
[ "$(req POST /token '.sig_ok')" = "true" ] && ok "JWT RS256 signe et verifie" || ko "JWT non verifie"
[ "$(req POST /token '.claims.scope')" = "https://www.googleapis.com/auth/androidpublisher" ] && ok "JWT : scope androidpublisher" || ko "scope"
[ "$(req POST /token '.claims.iss')" = "ci-test@example.iam.gserviceaccount.com" ] && ok "JWT : iss = client_email" || ko "iss"
[ "$(req POST /token '.grant')" = "urn:ietf:params:oauth:grant-type:jwt-bearer" ] && ok "jwt-bearer" || ko "grant_type"
[ "$(req POST 'applications/global.cpay.app/edits$' '.auth')" = "Bearer tok-test-123" ] && ok "edition creee avec le jeton" || ko "edition"
[ "$(req POST 'bundles' '.ct')" = "application/octet-stream" ] && [ "$(req POST bundles '.len')" = "2004" ] && ok "AAB envoye en octet-stream ($(req POST bundles '.len') octets)" || ko "envoi AAB"
T="$(req PUT 'tracks/internal' '.body')"
[ "$(echo "$T" | jq -r .track)" = internal ] && [ "$(echo "$T" | jq -r '.releases[0].versionCodes[0]')" = "5" ] \
  && [ "$(echo "$T" | jq -r '.releases[0].status')" = completed ] && [ "$(echo "$T" | jq -r '.releases[0].releaseNotes[0].language')" = "fr-FR" ] \
  && [ "$(echo "$T" | jq -r '.releases[0].releaseNotes[0].text')" = "Sécurité renforcée : verrou, cache chiffré." ] \
  && [ "$(echo "$T" | jq -r '.releases[0] | has("userFraction")')" = false ] && ok "canal : versionCodes, statut, notes fr-FR, pas de fraction" || ko "corps du canal : $T"
[ "$(jq -r 'select(.m=="POST" and (.p|test(":commit"))) | .p' "$D/log.jsonl" | wc -l)" = 1 ] && ok "edition validee (commit)" || ko "commit"
ORDER="$(jq -r '.m + " " + (.p|sub("\\?.*";"")|sub(".*/";""))' "$D/log.jsonl" | tr '\n' '|')"
[ "$ORDER" = "POST token|POST edits|POST bundles|PUT internal|POST edit-1:commit|" ] && ok "sequence token → edits → bundles → track → commit" || ko "sequence : $ORDER"
grep -q "tok-test-123\|PRIVATE KEY" "$D/out1" && ko "secret affiche" || ok "aucun jeton ni cle dans la sortie"

# --- promote : production progressive 10 %
: > "$D/log.jsonl"
bash "$S" promote --version-code 5 --track production --status inProgress --fraction 0.1 > "$D/out2" 2>&1 && ok "promote termine" || ko "promote : $(cat "$D/out2")"
T="$(req PUT 'tracks/production' '.body')"
[ "$(echo "$T" | jq -r '.releases[0].userFraction')" = "0.1" ] && [ "$(echo "$T" | jq -r '.releases[0].status')" = inProgress ] \
  && [ "$(echo "$T" | jq -r '.releases[0].versionCodes[0]')" = "5" ] && [ "$(echo "$T" | jq -r '.releases[0] | has("releaseNotes")')" = false ] \
  && ok "promote : production, inProgress, fraction 0.1, sans notes" || ko "promote corps : $T"
jq -e 'select(.p|test("bundles"))' "$D/log.jsonl" >/dev/null && ko "promote : envoi d'AAB inattendu" || ok "promote : aucun envoi d'AAB"

# --- status
: > "$D/log.jsonl"
bash "$S" status > "$D/out3" 2>&1 && grep -q "internal.*completed.*4" "$D/out3" && ok "status : canaux listes" || ko "status : $(cat "$D/out3")"
jq -e 'select(.m=="DELETE")' "$D/log.jsonl" >/dev/null && ok "status : edition abandonnee (DELETE)" || ko "status : pas de DELETE"

# --- refus
bash "$S" upload "$D/cpay-2.7.3.aab" --status inProgress >/dev/null 2>&1 && ko "inProgress sans fraction accepte" || ok "inProgress sans fraction refuse"
bash "$S" promote --track production >/dev/null 2>&1 && ko "promote sans version-code accepte" || ok "promote sans --version-code refuse"
bash "$S" upload "$D/absent.aab" >/dev/null 2>&1 && ko "fichier absent accepte" || ok "fichier absent refuse"
bash "$S" upload "$D/cpay-2.7.3.aab" --track "inconnu" > "$D/out4" 2>&1 && ko "canal inconnu accepte" || { grep -q "HTTP 404.*Track not found" "$D/out4" && ok "erreur API remontee (HTTP 404, message)" || ko "erreur API : $(cat "$D/out4")"; }
( unset PLAY_SERVICE_ACCOUNT_JSON_FILE; bash "$S" status >/dev/null 2>&1 ) && ko "sans compte de service accepte" || ok "sans compte de service refuse"
bash "$S" upload "$D/cpay-2.7.3.aab" --status bidon >/dev/null 2>&1 && ko "statut invalide accepte" || ok "statut invalide refuse"

[ $fail = 0 ] && echo "play-upload.test.sh : OK" || { echo "play-upload.test.sh : ECHEC"; exit 1; }
