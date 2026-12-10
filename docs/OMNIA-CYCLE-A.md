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
| `FREE_PERMANENT` | autorisé | prix **déclaré** et entièrement nul ; quotas jour/minute respectés |
| `LOCAL` | autorisé | endpoint loopback uniquement |
| `FREE_TRIAL` | refusé | `OMNIA_PROMOTIONAL_ENDPOINTS_ENABLED=true` |
| `PAID` | refusé | dépenses activées **et** budget jour/mois > 0 **et** ledger durable (`OMNIA_LEDGER`) |
| `UNKNOWN` | refusé | toujours (classe absente = `UNKNOWN`) |

- La gratuité ne se déduit jamais du nom (`…:free` sans classe = `UNKNOWN`).
- Une clé configurée n'autorise aucune dépense.
- `OMNIA_AUTO_TOPUP=true` est signalé comme violation et bloque tout `PAID`/`FREE_TRIAL` ; un fournisseur déclaré `autoTopup: true` est refusé.
- Appels parallèles : vérification et réservation dans une section sérialisée par isolate ; l'estimation est inscrite au ledger avant l'appel.
- Un modèle gratuit qui renvoie un coût > 0 est bloqué (`pricing_changed`) jusqu'à revérification humaine ; la dépense inattendue est journalisée.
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
