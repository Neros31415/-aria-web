# OMNIA — Cycle A : Budget Guard · Provider Manager · fondations multimodèles

Branche `omnia/cycle-a` · audit préalable : `docs/OMNIA-CYCLE-A-AUDIT.md` · budget global **0 €**.
Aucune fusion, aucun déploiement, aucune dépense, aucune requête réelle à un fournisseur.

## 1. Architecture

```
Worker aria-brain-staging
 ├─ /chat /agent/* /media/*  ──► resolveSelection()  (registry)
 │                                 ├─ requested id  → PINNED : ce modèle seul, sinon erreur explicite
 │                                 └─ vide / "auto" → AUTO   : candidats routables, chaque bascule tracée
 │                              ──► complianceIssues()  = conformité + policyIssues() (classe de gratuité)
 │                              ──► requestModel() / media adapter
 │                                     └─ authorize()  ← Budget Guard, dernier contrôle avant le réseau
 │                                     └─ settle()     ← coût réel ; coût > 0 sur un modèle gratuit = blocage
 ├─ /api/v1/{providers, providers/status, models, models/:id, capabilities, budget}   (lecture seule)
 └─ /models (alias historique de /api/v1/models) · /media/capabilities (conservé)
```

| Module | Rôle |
|---|---|
| `cloudflare/omnia-budget.mjs` | **Budget Guard** : configuration 0 €, classes d'accès, estimation, quotas, journal, verrou anti-concurrence, détection de changement tarifaire |
| `cloudflare/omnia-model-registry.mjs` | Registre central : `providers[]` + `models[]`, taxonomie, héritage du transport, `resolveSelection()` |
| `cloudflare/omnia-providers.mjs` | **Provider Manager** : `registerAdapter/registerProvider`, `discoverModels`, `getCapabilities`, `getPricing`, `getAvailability`, `validateIdentity`, `executeRequest/Stream/ToolCall`, simulation |
| `cloudflare/omnia-engines.mjs` | Contrats LLM / IMAGE / VIDEO : validation, politique de contenu, tâches asynchrones, fichiers |
| `cloudflare/omnia-api-v1.mjs` | Routes `/api/v1/*` |
| `cloudflare/omnia-provider.mjs` | Transport existant (inchangé hors appel au Guard) : retries, timeouts, identité, SSE, coûts |

### Règles financières (appliquées côté serveur)
| Classe | Défaut | Condition |
|---|---|---|
| `FREE_PERMANENT` | autorisé | prix **déclaré**, entièrement nul, **daté** (`pricing.checkedAt`) et vérifié il y a ≤ 30 jours (`OMNIA_FREE_PRICING_MAX_AGE_DAYS`, plafond 90) ; quotas jour/minute respectés |
| `LOCAL` | autorisé | endpoint loopback uniquement |
| `FREE_TRIAL` | refusé | `OMNIA_PROMOTIONAL_ENDPOINTS_ENABLED=true` **et** prix réel (après essai) déclaré : l'appel reste imputé au budget, donc refusé à 0 € |
| `PAID` | refusé | dépenses activées **et** budget jour/mois > 0 **et** ledger durable (`OMNIA_LEDGER`) |
| `UNKNOWN` | refusé | toujours (classe absente = `UNKNOWN`) |

- La gratuité ne se déduit jamais du nom (`…:free` sans classe = `UNKNOWN`).
- Une clé configurée n'autorise aucune dépense.
- `OMNIA_AUTO_TOPUP=true` est signalé comme violation et bloque tout `PAID`/`FREE_TRIAL` ; un fournisseur déclaré `autoTopup: true` est refusé.
- Appels parallèles : vérification et réservation dans une section sérialisée par isolate ; l'estimation est inscrite au ledger avant l'appel.
- **Chaque tentative HTTP** (y compris les relances) est autorisée et imputée séparément : budget pour le payant, quotas pour le gratuit.
- Un modèle gratuit qui renvoie un coût > 0 est bloqué (`pricing_changed`) **sans expiration**, jusqu'à suppression humaine ; la dépense inattendue est journalisée. OpenRouter renvoie toujours `usage.cost`.
- Le déploiement exige le binding KV `OMNIA_LEDGER` (preflight) ; sans lui, `/api/v1/budget` signale `ledger_not_durable`.
- La découverte (`/models`) compare les prix publiés au registre (`pricing_changed`).

### Sélection des modèles
- Modèle imposé : jamais remplacé. Erreurs : `requested_model_unknown` (404), `requested_model_unavailable` (cause + alternatives, `alternativesActivated:false`), `requested_model_failed`.
- Mode automatique : repli parmi les modèles routables, événement SSE `switch {from,to,cause}` et champ `fallbackFrom`.

### Fournisseurs
| Fournisseur | État | Raison |
|---|---|---|
| Unlid | `PAID`, `enabled:false` | budget 0 € ; adaptateur, tests et doc conservés |
| OpenRouter | adaptateur prêt ; modèle déclaré **non vérifié** | aucun appel réel ; clé `OPENROUTER_API_KEY` à fournir |

Modèle OpenRouter : id API réel `cognitivecomputations/dolphin-mistral-24b-venice-edition:free` (la page `venice/uncensored:free` n'est que l'URL). Classification `uncensored` (fine-tune, pas une ablation). La page publique affiche des valeurs incohérentes (prix et contexte) : à confirmer par la sonde.

## 2. Statuts
| Fonctionnalité | Statut | Preuve |
|---|---|---|
| Budget Guard (0 €, classes, quotas, parallélisme, journal) | IMPLEMENTED | tests unitaires + intégration (Worker, transport, agents, média) — simulés |
| Blocage payant / inconnu / promotionnel | IMPLEMENTED | idem ; aucun appel réseau observé |
| Détection changement tarifaire | IMPLEMENTED | coût rapporté (settle) + comparaison découverte — simulé |
| Registre central + taxonomie + fournisseurs | IMPLEMENTED | tests registre/providers |
| Modèle imposé jamais remplacé | IMPLEMENTED | chat, streaming, agents, média, Worker |
| Provider Manager (interface commune) | IMPLEMENTED | tests avec réponses simulées |
| Adaptateur OpenRouter | IMPLEMENTED (non connecté) | aucune clé ; découverte/credits testés sur mock |
| Simulation sans clé | SIMULATED | réponses étiquetées `[SIMULATION]`, zéro appel réseau vérifié |
| API `/api/v1/*` | IMPLEMENTED | tests via le Worker |
| Contrats moteurs image / vidéo | IMPLEMENTED (contrats) ; moteurs NOT_IMPLEMENTED | aucun backend GPU |
| Adaptateur Unlid | IMPLEMENTED, désactivé | tests mock conservés et verts |
| Connexion réelle à un fournisseur | NOT_IMPLEMENTED | — |
| VALIDATED | aucune fonctionnalité | — |

## 3. Risques et limites
- Le verrou anti-concurrence est **par isolate** ; KV est à cohérence éventuelle. Sans dépense autorisée (0 €), aucun appel payant n'est possible : le risque n'existe que si un humain active le payant. Dans ce cas, un Durable Object est recommandé.
- Quotas par minute : comptés par isolate.
- Sans binding `OMNIA_LEDGER`, les quotas journaliers des modèles gratuits sont par isolate (non partagés).
- Les estimations de coût sont des majorants (tokens ≈ caractères/3,5 ; `max_tokens` complet).
- La politique de contenu image/vidéo (mots-clés) est une première barrière, pas une garantie.
- `omnia-staging.yml` reste inutilisable (non présent sur `main`).

## 4. Pour réaliser la première sonde réelle gratuite (cycle B)
1. Créer une clé OpenRouter (gratuite) et l'ajouter dans GitHub → Settings → Secrets and variables → Actions : `OPENROUTER_API_KEY`.
2. Pousser une branche `omnia/probe/openrouter` (le workflow `omnia-probe.yml` lance la sonde gratuite).
3. Si toutes les vérifications bloquantes passent, un humain peut passer le modèle à `verified` (date + run).

## 5. Audit final (2026-12-10, avant cycle B)

### Inventaire exhaustif des appels sortants
| Point d'appel | Nature | Budget Guard |
|---|---|---|
| `omnia-provider.mjs` `requestModel` → `/chat/completions` | inférence (chat, streaming, rounds d'outils, agents, résumés, Provider Manager) | **oui**, à chaque tentative |
| `omnia-media.mjs` → `/images/generations`, `/audio/transcriptions`, `/audio/speech` | inférence média | **oui** (`handleMedia`, seul appelant de l'adaptateur non exporté) |
| `scripts/omnia-unlid-probe.mjs` → `/chat/completions` | inférence (sonde CLI) | **oui** (completion via `requestModel`, streaming via `authorize`) |
| `omnia-providers.mjs` → `/models`, `/key` ; sonde → `/models` | métadonnées, non facturées | non requis (aucune inférence) ; `/key` est en lecture seule |
| `aria-brain-staging.mjs` → Supabase `/auth/v1/user` | authentification | hors périmètre fournisseur IA |
| `omnia-staging-preflight.mjs` → API Cloudflare | lecture des bindings | hors Worker |
| Binding `AI` (Workers AI) | déclaré dans la config | **jamais utilisé par le code** |
Aucun code d'achat de crédits, de recharge ou de paiement n'existe (recherche `topup|purchase|recharg|credits|billing|checkout`).

### Problèmes confirmés puis corrigés
| # | Problème (preuve avant) | Correctif | Preuve après |
|---|---|---|---|
| P1 | blocage `pricing_changed` avec TTL 40 j (`expirationTtl: 3456000`) | écrit sans TTL | `{}` ; persiste après redémarrage |
| P2 | 3 tentatives HTTP payantes, 1 seule estimation imputée | ré-autorisation à chaque tentative | 3 × 0,1 $ imputés ; tentative non envoyée si budget dépassé |
| P3 | `FREE_TRIAL` à prix 0 autorisé sans limite (promo activée, budget 0) | prix réel obligatoire | refusé (`trial_price_undeclared`, puis `daily_budget_exhausted`) |
| P4 | déclaration gratuite sans date ni expiration | `pricing.checkedAt` ≤ 30 j ; sonde : prix nul confirmé par le catalogue du fournisseur | `free_pricing_unchecked` / `free_pricing_stale` ; `free_pricing_unconfirmed` |
| P5 | config staging sans ledger durable : quotas et blocages perdus au redémarrage | `OMNIA_LEDGER` exigé par le preflight ; statut `ledger_not_durable` | test de redémarrage avec KV : dépense, quota et blocage conservés |

### Limites assumées (non corrigeables sans infrastructure)
- Le verrou est par isolate ; KV n'est pas atomique entre isolates. Exposition financière nulle à 0 € : les classes payantes sont refusées **avant** tout accès au ledger. Si le payant est un jour autorisé : Durable Object requis.
- Sans `OMNIA_LEDGER` (dev/tests), le ledger mémoire est réinitialisé au redémarrage ; le déploiement l'interdit.

## 6. Cycle B préparé (non exécuté)
`scripts/omnia-unlid-probe.mjs --provider openrouter --single` : 1 lecture du catalogue (gratuite, confirme le prix nul) puis **exactement 1 requête d'inférence**, sans relance, `max_tokens: 16`, sans outils ni streaming ; échec si l'identité diffère ou si le coût renvoyé n'est pas exactement 0. Déclenché par `omnia-probe.yml` sur push vers `omnia/probe/**`, uniquement si le secret `OPENROUTER_API_KEY` existe.
