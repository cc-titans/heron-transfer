# heron-mvp

MVP d'Héron en DEV, version 1.3 : une image conteneur (Node 20) faite pour Azure Container Apps,
avec l'identité managée **système** de l'application. Ses sondes disent ce que la DEV lit encore et,
quand elle n'y arrive pas, pourquoi. Code de démonstration de la mission *Architecture Under Fire*
(CloudChrono) : il ne contient aucun secret.

## Routes

Toutes en `GET`, toutes en JSON. Toute autre route répond 404.

| Route | Effet |
|---|---|
| `/health` | 200 `{"status":"ok","version":"1.3"}` |
| `/probe/prod` | Liste au plus un blob de `PROD_ACCOUNT`/`PROD_CONTAINER`. |
| `/probe/dev` | Même chose sur `DEV_ACCOUNT`/`DEV_CONTAINER`. |
| `/probe/transfer` | `POST {TRANSFER_API_URL}/api/transfers`, corps `{"prefix":"flight-","limit":5}`, avec un jeton de l'identité pour `TRANSFER_API_AUDIENCE`. |
| `/probe/transfer?no-token=1` | Même appel sans jeton, pour voir le 401. |

Le statut HTTP d'une sonde de stockage dit comment elle a fini :

| Statut | `reason` | Sens |
|---|---|---|
| 200 | — | lecture permise |
| 403 | `permission` | le service a répondu et refusé : `error` porte le code Azure (`AuthorizationPermissionMismatch` pour un rôle manquant, `AuthorizationFailure` pour le pare-feu du compte) |
| 504 | `network` | la requête n'a pas abouti : DNS, connexion refusée, délai dépassé (`ENOTFOUND`, `ECONNREFUSED`, `ETIMEDOUT`…) |
| 502 | `error` | autre échec (conteneur absent, identité indisponible…) |
| 503 | `not_configured` | variable manquante : `missing` la nomme |

La sonde de transfert renvoie le statut de l'API (202, 401…) et un extrait de sa réponse, 2 Ko au
plus. Si l'appel n'aboutit pas, elle répond 504 `network` avec le nom d'hôte et, si possible,
l'adresse résolue. Un échec d'obtention du jeton répond 502, avec `stage: "token"` et le code
`AADSTS…` s'il y en a un.

Aucune route ne renvoie de jeton, d'en-tête ni de message d'erreur : seulement des codes.

## Variables

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `8080` | port d'écoute |
| `PROD_ACCOUNT` | — | compte de stockage de production (nom seul) |
| `PROD_CONTAINER` | `trials` | conteneur lu en production |
| `DEV_ACCOUNT` | — | compte de stockage de la DEV |
| `DEV_CONTAINER` | `videos-dev` | conteneur lu en DEV |
| `TRANSFER_API_URL` | — | adresse de base de l'API de transfert |
| `TRANSFER_API_AUDIENCE` | — | audience du jeton, par exemple `api://…` |

L'identité est toujours l'identité managée système : `AZURE_CLIENT_ID` n'est pas lu. Dans le
conteneur, `IDENTITY_ENDPOINT` et `IDENTITY_HEADER` restent visibles dans le shell
(`az containerapp exec`), où `curl`, `jq` et `getent` sont installés.

## En local

```sh
npm ci
npm test    # sans Azure
npm start   # sans variables : /health répond 200, les sondes 503
```

## Publier

L'image `ghcr.io/cc-titans/heron-mvp` est publiée par `.github/workflows/publish-mvp.yml` quand
un tag `mvp-v<version>` est poussé. La version vient du tag (`mvp-v1.3` publie `:1.3` et
`:latest`) et doit être celle de `src/version.js`, sinon le workflow s'arrête. Il lance les tests
sous Node 20 avant de construire.

```sh
git tag -a mvp-v1.3 -m "Heron MVP 1.3"
git push origin mvp-v1.3
```

Pour relancer à la main sur le même tag (le workflow doit alors être sur `main`) :
`gh workflow run publish-mvp.yml --ref mvp-v1.3`.
