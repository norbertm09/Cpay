#!/usr/bin/env bash
# ============================================================================
# C-Pay — publication de l'application Android sur Google Play (API Android Publisher v3), sans action tierce.
#
#   ./scripts/play-upload.sh upload  <fichier.aab> [--track internal] [--status completed] [--fraction 0.1]
#                                    [--notes <fichier>] [--lang fr-FR]
#   ./scripts/play-upload.sh promote --version-code <N> [--track production] [--status inProgress] [--fraction 0.1]
#                                    [--notes <fichier>] [--lang fr-FR]
#   ./scripts/play-upload.sh status  [--track <canal>]
#
# Canaux Google Play : internal (tests internes), alpha (tests fermes), beta (tests ouverts), production, ou le nom
# d'un canal ferme personnalise. Statuts : completed (publie a 100 %), inProgress (deploiement progressif, --fraction
# obligatoire, ex. 0.1 = 10 %), halted, draft (brouillon : seul statut accepte tant que l'application n'a jamais ete
# publiee depuis la console).
#
# Identifiants : compte de service Google Cloud autorise dans la Play Console (docs/MOBILE-STORES.md § 1.9), fourni par
#   PLAY_SERVICE_ACCOUNT_JSON_FILE=<chemin du JSON>  ou  PLAY_SERVICE_ACCOUNT_JSON=<contenu du JSON>.
# Autres variables : PLAY_PACKAGE (defaut global.cpay.app), PLAY_API_BASE, PLAY_TOKEN_URL (tests).
# Le script n'affiche jamais la cle privee ni le jeton d'acces. Dependances : curl, jq, openssl.
# ============================================================================
set -euo pipefail

PKG="${PLAY_PACKAGE:-global.cpay.app}"
API="${PLAY_API_BASE:-https://androidpublisher.googleapis.com}"
TOKEN_URL="${PLAY_TOKEN_URL:-https://oauth2.googleapis.com/token}"
SCOPE="https://www.googleapis.com/auth/androidpublisher"

usage() { sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
die() { echo "ERREUR : $*" >&2; exit 1; }
for t in curl jq openssl; do command -v "$t" >/dev/null || die "outil manquant : $t"; done

CMD="${1:-}"; [ -n "$CMD" ] || usage; shift
TRACK="" STATUS="" FRACTION="" NOTES="" LANG_CODE="fr-FR" AAB="" VCODE=""
case "$CMD" in
  upload)  AAB="${1:-}"; [ -n "$AAB" ] && [ "${AAB#--}" = "$AAB" ] || die "upload : fichier .aab attendu"; shift
           [ -s "$AAB" ] || die "fichier introuvable ou vide : $AAB"; TRACK=internal; STATUS=completed ;;
  promote) TRACK=production; STATUS=completed ;;
  status)  ;;
  -h|--help|help) usage ;;
  *) die "commande inconnue : $CMD" ;;
esac
while [ $# -gt 0 ]; do
  case "$1" in
    --track)        TRACK="${2:-}"; shift 2 ;;
    --status)       STATUS="${2:-}"; shift 2 ;;
    --fraction)     FRACTION="${2:-}"; shift 2 ;;
    --notes)        NOTES="${2:-}"; shift 2 ;;
    --lang)         LANG_CODE="${2:-}"; shift 2 ;;
    --version-code) VCODE="${2:-}"; shift 2 ;;
    *) die "option inconnue : $1" ;;
  esac
done
case "$STATUS" in ""|completed|inProgress|halted|draft) ;; *) die "--status : completed | inProgress | halted | draft" ;; esac
if [ "$STATUS" = inProgress ]; then
  echo "$FRACTION" | grep -Eq '^0?\.[0-9]+$|^1(\.0+)?$' || die "--status inProgress exige --fraction (0 < f <= 1, ex. 0.1)"
fi
[ "$CMD" != promote ] || echo "$VCODE" | grep -Eq '^[0-9]+$' || die "promote : --version-code <entier> obligatoire"
[ -z "$NOTES" ] || [ -s "$NOTES" ] || die "notes de version introuvables : $NOTES"
case "$TRACK" in *[!A-Za-z0-9._-]*) die "nom de canal invalide : $TRACK" ;; esac

# ─── Compte de service → jeton d'acces (JWT RS256 signe par openssl) ────────────────────────────────────────
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT; chmod 700 "$TMP"
SA="$TMP/sa.json"
if [ -n "${PLAY_SERVICE_ACCOUNT_JSON_FILE:-}" ]; then cp "$PLAY_SERVICE_ACCOUNT_JSON_FILE" "$SA"
elif [ -n "${PLAY_SERVICE_ACCOUNT_JSON:-}" ]; then printf '%s' "$PLAY_SERVICE_ACCOUNT_JSON" > "$SA"
else die "PLAY_SERVICE_ACCOUNT_JSON_FILE ou PLAY_SERVICE_ACCOUNT_JSON manquant (compte de service Google Play)"; fi
chmod 600 "$SA"
jq -e '.client_email and .private_key' "$SA" >/dev/null 2>&1 || die "compte de service : JSON sans client_email / private_key"
EMAIL="$(jq -r .client_email "$SA")"
jq -r .private_key "$SA" > "$TMP/key.pem"

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
NOW="$(date +%s)"
HDR="$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)"
CLAIMS="$(jq -nc --arg iss "$EMAIL" --arg scope "$SCOPE" --arg aud "$TOKEN_URL" --argjson iat "$NOW" --argjson exp "$((NOW + 3600))" \
  '{iss:$iss,scope:$scope,aud:$aud,iat:$iat,exp:$exp}' | b64url)"
SIG="$(printf '%s.%s' "$HDR" "$CLAIMS" | openssl dgst -sha256 -sign "$TMP/key.pem" -binary | b64url)"
JWT="$HDR.$CLAIMS.$SIG"
TCODE="$(curl -sS -o "$TMP/token.json" -w '%{http_code}' -X POST "$TOKEN_URL" \
  --data-urlencode "grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer" --data-urlencode "assertion=$JWT")" \
  || die "serveur de jetons injoignable ($TOKEN_URL)"
case "$TCODE" in 2*) ;; *) die "jeton d'acces refuse (HTTP $TCODE) : $(jq -r '.error_description // .error // "reponse illisible"' "$TMP/token.json" 2>/dev/null | head -c 300)" ;; esac
TOKEN="$(jq -r '.access_token // empty' "$TMP/token.json")"; [ -n "$TOKEN" ] || die "jeton d'acces absent de la reponse"
printf 'Authorization: Bearer %s\n' "$TOKEN" > "$TMP/auth.h"; chmod 600 "$TMP/auth.h"
rm -f "$TMP/key.pem" "$SA" "$TMP/token.json"

# ─── Appels API (le jeton ne passe que par le fichier d'en-tete) ────────────────────────────────────────────
BASE="$API/androidpublisher/v3/applications/$PKG"
call() { # call <methode> <url> [options curl...]  → corps dans $TMP/resp.json, code HTTP affiche en cas d'erreur
  local m="$1" u="$2"; shift 2
  local code
  code="$(curl -sS -o "$TMP/resp.json" -w '%{http_code}' -X "$m" -H "@$TMP/auth.h" -H 'Accept: application/json' "$@" "$u")" || die "appel $m $u impossible"
  case "$code" in 2*) ;; *) die "HTTP $code sur $m ${u#"$API"} : $(jq -r '.error.message // .' "$TMP/resp.json" 2>/dev/null | head -c 600)" ;; esac
}

if [ "$CMD" = status ]; then
  call POST "$BASE/edits" -H 'Content-Type: application/json' -d '{}'
  EDIT="$(jq -r .id "$TMP/resp.json")"
  if [ -n "$TRACK" ]; then call GET "$BASE/edits/$EDIT/tracks/$TRACK"; else call GET "$BASE/edits/$EDIT/tracks"; fi
  jq -r '(.tracks // [.]) [] | .track as $t | (.releases // []) [] | "\($t)\t\(.status)\t\(.versionCodes // [] | join(","))\t\(.name // "")\t\(.userFraction // "")"' "$TMP/resp.json" \
    | { echo "canal	statut	versionCodes	nom	fraction"; cat; } | column -t -s '	' 2>/dev/null || cat "$TMP/resp.json"
  curl -sS -o /dev/null -X DELETE -H "@$TMP/auth.h" "$BASE/edits/$EDIT" || true
  exit 0
fi

echo "Google Play : $PKG — $CMD → canal $TRACK, statut $STATUS${FRACTION:+ (fraction $FRACTION)}"
call POST "$BASE/edits" -H 'Content-Type: application/json' -d '{}'
EDIT="$(jq -r .id "$TMP/resp.json")"; [ -n "$EDIT" ] && [ "$EDIT" != null ] || die "edition non creee"

if [ "$CMD" = upload ]; then
  echo "  envoi de $(basename "$AAB") ($(du -h "$AAB" | cut -f1))…"
  call POST "$API/upload/androidpublisher/v3/applications/$PKG/edits/$EDIT/bundles?uploadType=media" \
    -H 'Content-Type: application/octet-stream' --data-binary "@$AAB"
  VCODE="$(jq -r '.versionCode // empty' "$TMP/resp.json")"; [ -n "$VCODE" ] || die "versionCode absent de la reponse d'envoi"
  echo "  AAB accepte : versionCode $VCODE"
fi

NOTES_JSON='[]'
if [ -n "$NOTES" ]; then
  NOTES_JSON="$(jq -Rsc --arg l "$LANG_CODE" '[{language:$l, text:(. | rtrimstr("\n") | .[0:500])}]' "$NOTES")"
fi
RELEASE="$(jq -nc --arg vc "$VCODE" --arg st "$STATUS" --arg fr "$FRACTION" --argjson notes "$NOTES_JSON" \
  '{versionCodes:[$vc], status:$st} + (if $fr != "" then {userFraction:($fr|tonumber)} else {} end) + (if ($notes|length) > 0 then {releaseNotes:$notes} else {} end)')"
printf '{"track":"%s","releases":[%s]}' "$TRACK" "$RELEASE" > "$TMP/track.json"
call PUT "$BASE/edits/$EDIT/tracks/$TRACK" -H 'Content-Type: application/json' --data-binary "@$TMP/track.json"
call POST "$BASE/edits/$EDIT:commit" -H 'Content-Type: application/json' -d '{}'
echo "  edition validee : versionCode $VCODE sur le canal $TRACK ($STATUS)"
echo "Console : https://play.google.com/console → $PKG → Versions → $TRACK"
