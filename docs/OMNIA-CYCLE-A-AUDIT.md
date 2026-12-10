# OMNIA — Cycle A : rapport d'audit (avant modification)

Date : 2026-12-10 · Branche : `omnia/cycle-a` (base `omnia/cycle-4.1-probe` @ `69f397f`) · Auteur : Claude
Portée : audit du dépôt et faisabilité « 0 € » du programme multimodèle. **Aucun code modifié dans ce commit.**

## 1. État Git et CI
| Élément | État constaté |
|---|---|
| `main` | `7c5edb2`, non touché |
| `omnia/cycle-4.1` | `db4be66`, inchangé depuis la passation |
| `omnia/cycle-4.1-probe` | `69f397f` : correctif de sonde + workflow `omnia-probe.yml` + doc |
| Tests | 148/148 (node --test, CI « OMNIA checks » run 48431255745). **Tous simulés** |
| Sonde Unlid réelle | jamais exécutée : secret `UNLID_API_KEY` vide (run 48431004182) |
| `omnia-staging.yml` | inutilisable tant qu'il n'est pas sur `main` (`workflow_dispatch` exige la branche par défaut) |

## 2. Architecture existante (réutilisable)
| Composant | Fichier | Verdict |
|---|---|---|
| Registre conforme (classification, vérification humaine datée, HTTPS/localhost, clé `OMNIA_PROVIDER_KEY_*`, modalité) | `cloudflare/omnia-model-registry.mjs` | **Réutiliser** : c'est la base du Provider Manager |
| Transport OpenAI-compatible (retries idempotents, backoff, timeouts, classes d'erreur, identité stricte, tool_calls, reasoning, usage, coût) | `cloudflare/omnia-provider.mjs` | **Réutiliser tel quel** : c'est le cœur du LLM Engine |
| Routage (vision, contexte, tool calling, modes) + SSE `/chat` | `cloudflare/omnia-intelligence.mjs` | Réutiliser, corriger le forçage de modèle (§4.1) |
| Boucle agentique, permissions L1–L5, suspend/resume signé, journal KV | `omnia-cognitive.mjs`, `omnia-agent-routes.mjs` | Réutiliser ; plafond de coût par run déjà présent |
| Contrat média (`/media/capabilities`, image OpenAI-compatible, STT, TTS ; vidéo/3D/édition = 501) | `cloudflare/omnia-media.mjs` | Réutiliser le contrat ; ajouter jobs asynchrones |
| Worker (auth session/D1, mémoire consentie, validation d'entrée) | `cloudflare/aria-brain-staging.mjs` | Conserver ; routes actuelles `/chat /models /agents /media/* /agent/* /memory /health` |
| HUD PWA (chat streaming, Lab, carte 2D/3D, GLB) | `omnia/` | Point d'intégration unique pour l'espace multimédia (cycle E) |
| Secrets | `.env.example`, Worker secrets | Aucun secret côté client : le front n'envoie que le jeton de session |

## 3. Constats bloquants pour la contrainte 0 €
Sources vérifiées le 2026-12-10 (liens dans §7).

| Fournisseur | Ce qui est réellement gratuit | Modèles conformes (ablités/uncensored/heretic) ? | Classe OMNIA proposée |
|---|---|---|---|
| Unlid | rien : solde prépayé | oui (DeepSeek V4.1 Flash abliterated…) | **PAID** |
| OpenRouter | modèles `:free` : 20 req/min, 50 req/jour sans achat de crédits | **un seul trouvé** : `venice/uncensored:free` (Dolphin Mistral 24B Venice Edition, *entraîné sans refus*, pas ablité) | **FREE_PERMANENT** (quota, révocable sans préavis) |
| Cloudflare Workers AI | 10 000 neurons/jour, remise à zéro quotidienne | non : modèles standard uniquement | FREE_PERMANENT, mais **classique** (hors politique LLM) |
| Groq | free tier sans carte, limité par requêtes/tokens | non : modèles standard | FREE_PERMANENT, **classique** |
| Hugging Face Inference Providers | crédits mensuels très faibles (≈ 0,10 $ ; discussions sur leur suppression) | dépend du provider ; la plupart des dérivés ablités ne sont déployés chez aucun provider | **FREE_TRIAL** au mieux |
| Venice (direct) | 10 prompts texte + 15 images/jour, modèles de base | partiel | FREE_TRIAL / à vérifier |
| Kitani | aucune gratuité trouvée ; catalogue standard (DeepSeek, GLM, Gemma…) | non constaté | PAID |
| UncensoredLabs, abliteration.ai | crédits d'essai | oui | **FREE_TRIAL** (activation explicite) |

Conséquences :
1. **Le modèle par défaut actuel (Unlid) est PAID.** Avec `PAID_ENDPOINTS_ENABLED=false`, il doit être désactivé par défaut. La sonde du cycle 4.1 elle-même est une dépense (faible) qui exige une autorisation explicite.
2. **Un seul LLM conforme gratuit trouvé** (OpenRouter `venice/uncensored:free`, 50 req/jour, contexte 32K). Il faut une clé OpenRouter gratuite ; à vérifier : tool calling, streaming, identité renvoyée.
3. **Image et vidéo réelles à 0 € : aucun chemin constaté.** Lustify/Illustrious/Pony/NoobAI (SDXL) et Wan 2.2 exigent un GPU (TI2V-5B : ≈ 8 Go VRAM ; A14B : 24–80 Go). L'utilisateur n'a pas d'ordinateur ; ce conteneur n'a pas de GPU. Le mode LOCAL n'est donc pas exploitable aujourd'hui. Les moteurs peuvent être construits et testés en **SIMULATED** ; la génération réelle reste **BLOCKED** jusqu'à ce qu'un hôte GPU (gratuit ou autorisé) existe.
4. Modèles candidats : poids **existants** sur Hugging Face (Gemma 4 31B heretic `coder3101/gemma-4-31B-it-heretic`, dérivés ablités Qwen 35B-A3B, etc.), mais **aucun hébergement gratuit** constaté pour eux. Les noms cités dans le cahier des charges (« Qwen 3.8 27B Uncensored », « GLM 5.3 Flash Uncensored ») ne sont pas inscrits au catalogue tant qu'un endpoint réel n'a pas été vérifié.
5. Licences : Wan 2.2 = Apache-2.0 (vérifié). Les checkpoints SDXL communautaires ont des licences propres (souvent CreativeML OpenRAIL++-M) : à vérifier modèle par modèle avant inscription.

## 4. Défauts techniques identifiés
| # | Défaut | Impact | Correctif proposé (cycle A/B) |
|---|---|---|---|
| 4.1 | `candidates()` place le modèle demandé en tête puis **bascule sur d'autres modèles** en cas d'échec (chat, agents, média). L'événement SSE `route` le montre, mais un modèle *imposé* par l'utilisateur est quand même remplacé | Contraire à « ne jamais remplacer le modèle demandé » | Mode `pinned` : modèle imposé → aucun repli, erreur explicite |
| 4.2 | **Aucune garde budgétaire globale** : seul un plafond par run agentique (0,25 $) existe ; `/chat` et `/media` n'ont aucune limite | Dépense non bornée dès qu'une clé payante est posée | Module `omnia-budget.mjs` : budget jour/mois = 0, refus avant appel |
| 4.3 | Un modèle **sans `pricing`** a un coût `null`, traité comme non bloquant | Un endpoint au tarif inconnu passerait pour gratuit | Classe d'accès obligatoire ; `UNKNOWN` = bloqué |
| 4.4 | Pas de notion de gratuité (`FREE_PERMANENT / FREE_TRIAL / PAID / LOCAL / UNKNOWN`) | Impossible d'appliquer la règle 0 € | Champ `access` par endpoint + validation |
| 4.5 | Code mort à identité **laxiste** : `sameModel` (registry) et `sameModelLoose` (intelligence), qui acceptent toute chaîne *contenant* l'id | Risque de réutilisation contraire à l'identité stricte | Suppression |
| 4.6 | Média : génération image **synchrone**, pas de jobs, pas d'annulation, pas de stockage des résultats (data-URL en réponse) | Inadapté à la vidéo et à ComfyUI | Jobs asynchrones (KV), `GET/DELETE /jobs/:id` |
| 4.7 | Le registre n'accepte que HTTPS ou `http://localhost` | Un ComfyUI distant devra être en HTTPS : bonne protection SSRF, à conserver | Liste d'hôtes autorisés par fournisseur |
| 4.8 | Pas de routes `/api/v1/*` | Contrat demandé absent | Alias versionnés, anciennes routes conservées |
| 4.9 | Pas de taxonomie « ablité / entraîné sans refus / jailbreaké / classique » | Classification actuelle : `abliterated, uncensored, heretic, low-refusal-derivative` | Ajouter `method` normalisé ; `jailbreak` et `classic` jamais conformes |

## 5. Sécurité — points à garantir dans les cycles suivants
- Secrets serveur uniquement (déjà vrai), jamais dans les logs (déjà testé pour Unlid) ; à étendre aux nouveaux adaptateurs.
- Contenus adultes fictifs : un filtrage par mots-clés du prompt ne suffit pas. Garde-fous requis : refus de toute référence à des mineurs, **interdiction de l'image-to-image / vidéo adulte à partir d'une photo fournie** (risque de deepfake non consenti), journalisation, respect des CGU des fournisseurs. Aucune promesse de « blocage parfait ».
- ComfyUI : seuls des workflows versionnés et revus dans le dépôt (empreinte SHA-256) peuvent être soumis ; aucune extension installée automatiquement.
- Uploads : taille max, MIME vérifié par signature d'octets, pas d'URL externe arbitraire (SSRF).

## 6. Plan du cycle A (proposé, réversible, sans dépense)
1. `omnia-budget.mjs` — Budget Guard : `MONTHLY_BUDGET=0`, `DAILY_BUDGET=0`, `AUTO_TOPUP=false`, `PAID_ENDPOINTS_ENABLED=false` ; estimation avant appel ; refus par défaut ; journal des dépenses ; détection de changement tarifaire (empreinte des prix).
2. Classe d'accès par endpoint + validation dans le registre (`UNKNOWN` et `PAID` non routables par défaut, `FREE_TRIAL` sur activation explicite).
3. Mode `pinned` (aucun repli quand le modèle est imposé).
4. Contrats `/api/v1/*` (models, providers, providers/status, capabilities, budget, jobs) en alias, sans casser l'existant.
5. Interfaces des moteurs (LLM / Image / Vidéo / ComfyUI) : contrats et validations seulement ; adaptateurs réels aux cycles B–D.
6. Tests unitaires de chaque règle économique (budget zéro, payant bloqué, pas de recharge, essai = opt-in, prix modifié).

Critère de sortie du cycle A : tous les tests verts, aucun endpoint payant routable par défaut, rapport avec statuts NOT_IMPLEMENTED → VALIDATED.

## 7. Sources
- Cloudflare Workers AI pricing : https://developers.cloudflare.com/workers-ai/platform/pricing/
- OpenRouter limits / free variant : https://openrouter.ai/docs/api/reference/limits · https://openrouter.ai/venice/uncensored:free
- Hugging Face Inference Providers pricing : https://huggingface.co/docs/inference-providers/pricing
- Groq free tier : https://community.groq.com/t/is-there-a-free-tier-and-what-are-its-limits/790
- Venice free tier : https://decrypt.co/resources/what-is-venice-ai-the-privacy-focused-chatbot
- Kitani catalogue : https://mastra.ai/models/providers/kitani
- Wan 2.2 licence et VRAM : https://docs.comfy.org/tutorials/video/wan/wan2_2 · https://huggingface.co/Wan-AI/Wan2.2-TI2V-5B
- Gemma 4 31B heretic : https://huggingface.co/coder3101/gemma-4-31B-it-heretic
