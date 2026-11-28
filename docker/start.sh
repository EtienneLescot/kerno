#!/bin/sh
# Point d'entrée unique de l'image : KERNO_APP choisit le service (Serverless Containers : une
# image, quatre conteneurs). migrate applique les migrations et le seed (CD, avec l'URL admin).
set -eu
case "${KERNO_APP:-bus}" in
  bus|control|worker) exec node --import tsx "apps/${KERNO_APP:-bus}/src/main.ts" "$@" ;;
  migrate) node --import tsx packages/db/src/cli.ts up && exec node --import tsx packages/db/src/cli.ts seed ;;
  *) echo "KERNO_APP inconnu : ${KERNO_APP}" >&2; exit 64 ;;
esac
