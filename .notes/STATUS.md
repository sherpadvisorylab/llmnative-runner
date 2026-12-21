# Stato

| Versione | Stato | Note |
|---|---|---|
| 2.20.0 | ✅ pubblicata | Issue #22: le chat d'agente: un agente di un pacchetto, un repository clonato (token solo per il clone), l'area di lavoro e la conversazione tenute alla chiusura per `keepDays` e ridate al messaggio dopo, le domande con scelte (`question`), i file letti (`/files`); Python 3 e `uv` nell'immagine. Da provare su un runner vero: clone, ripresa con `--continue` dopo la chiusura, `uv run` di una skill. |
| 2.19.3 | ✅ pubblicata | Issue #20: un turno che ha lasciato l'issue non è un fallimento anche se il controllo CI l'ha già rimandata al suo agente (`leftInTurn` dai commenti, dopo l'inizio della run); un repository con una CR ancora al controllo CI riguardato dal runner dopo un minuto (`repositories.again` di `select`), non da un timer del container dell'evento. |
| 2.19.2 | ✅ pubblicata | Issue #18: il controllo CI di un'issue chiuso una volta sola (i lanci di un repository uno alla volta, da `select` ai claim); una PR che dopo un push non si unisce più passa al risolutore dei conflitti nello stesso giro (tre domande a GitHub, tre secondi l'una dall'altra), non alla riconciliazione. |
| 2.19.1 | ✅ pubblicata | Issue #16: l'indirizzo dell'App di un tenant con tutti i workflow `github-issues` spenti risponde 202 e conta `unrouted` (prima 404); 404 solo senza pacchetti del tipo. Commenti dei turni falliti senza blocco di codice vuoto. |
| 2.19.0 | ✅ pubblicata | Issue #14: il workflow su issue di GitHub come tipo del runner (`github-issues`): il motore di Playbook e il suo agente nel runner, pacchetti senza codice e di un tenant, connessioni `github` e `memory` del tenant con un solo webhook smistato per repository, contratto versionato, copia dalla configurazione di `playbook`. |
| 2.18.0 | ✅ pubblicata | Issue #13: l'immagine di un runner costruito FROM llmnative-runner (`RUNNER_IMAGE`, `RUNNER_IMAGE_VERSION`) in `/health` e nello stato, e l'aggiornamento da sé alle versioni di quell'immagine (agentico#50). |
| 2.17.0 | ✅ pubblicata | Issue #12: il progetto e l'agente della scelta nell'origine della run (`origin.choice`), in lettura e nella notifica, per l'Attività di Agentico (CR-064). |
| 2.16.0 | ✅ pubblicata | Issue #11: il modello di un agente del workflow risolto alla partenza della run: le scelte per progetto e agente (`GET\|PUT /v1/choices`, scritte da Agentico), poi i modelli dell'oggetto, poi il default del tenant; senza nulla la run non parte (`no-default`). |
| 2.15.0 | ✅ pubblicata | Agentico #44: le regole di un workflow per tenant (`runMinutes`, `failuresToError`, `maxPerGroup`) con `GET\|PUT /v1/tenant/workflows/<o>/<n>/rules`, sopra quelle del manifest; `null` le rimette. |
| 2.14.0 | ✅ pubblicata | Issue #10: i limiti della macchina (`maxRuns`, `agentMemory`, `agentCpus`) impostabili dalla piattaforma con `GET\|PUT /v1/platform/limits`, salvati nel volume, senza riavvio; `null` torna all'ambiente. |
| 2.13.1 | ✅ pubblicata | I comandi di un agente opencode come step della run; una run fermata perché muta dice cosa stava facendo (problems). |
| 2.13.0 | ✅ pubblicata | `MAX_RUNS`: le run di agenti in background alla volta su tutta la macchina (i worker dello studio); le altre aspettano in coda. `load.runs`/`load.maxRuns` nello stato della piattaforma. |
| 2.12.0 | ✅ pubblicata | Fase R6 (issue #9): `chat: false` nel manifest di un agente, tenuto e nel catalogo: un agente solo per i workflow, che le app non offrono in chat. |
| 2.11.0 | ✅ pubblicata | Fase R5 (issue #8): `options.models` in ordine per una run e per un oggetto di `select` (il primo collegato con credito), `until` delle run harness senza credito, nei workflow `no-credit` non è un fallimento e l'oggetto riparte subito sul modello successivo con credito. |
| 2.10.0 | ✅ pubblicata | Fase R4 (issue #7): hook `prepare` (repository clonato nell'area di lavoro, variabili nell'ambiente, segreti mascherati, eccezione dichiarata: il token nel container dell'agente), gruppi (`maxPerGroup`), fallimenti di fila (`failuresToError`), durata (`runMinutes`), modello per oggetto. Da provare su un runner vero: clone e push con un token d'installazione, Claude Code con Bash nel container. |
| 2.9.0 | ✅ pubblicata | Fase R3 (issue #6): pacchetti `workflow` con hooks `verify`/`select`/`apply` nei container, trigger webhook (indirizzo non indovinabile), orari (cron nel fuso del tenant) e lancio a mano; motore deterministico con route dalla fonte (dispatch) o dal routing, claim per oggetto, `apply`, catena; lanci non interattivi (`writes: "auto"`); notifica firmata all'app. Da provare su un runner vero: hooks nei container, webhook di GitHub. |
| 2.8.0 | ✅ pubblicata | Fase R2 (issue #5): agenti `harness` con i loro tools, run in background con coda, eventi, scritture in attesa di una persona (approve/reject, interattivo), sessioni, ripresa dopo un riavvio. `POST /v1/run` senza `wait`/`async` resta sincrono. Da provare su un runner vero: harness con tools nei container. |
| 2.7.0 | ✅ pubblicata | Pacchetti, fase R1 (issue #4): sotto agenti `model` e tools (Node, Python) registrati dalle app proprietarie, attivi e configurati per tenant, `POST /v1/run` sincrono. Da provare su un runner vero: il container dei tools (`dockerToolHost`). |
| 2.0.0 | ✅ pronta | Tenant = organizzazione (issue #1, fase 1 del riordino di Agentico): chiavi di piattaforma per app che vedono le organizzazioni che creano o che l'admin concede; etichette app e progetto sui lanci; migrazione da `<app>-<org>` con unione degli account. |
| 1.0.0 | 🔄 in rilascio | Estratto da Playbook 0.53.0 (storia mantenuta). API v1, account per persona, installer, console, pacchetto. |

## Da fare dopo la 1.0.0

- Prova su una VPS nuova fuori da Google e senza Coolify (install.sh, TLS, pairing, una chat vera).
- Playbook: immagine `FROM llmnative-runner` con i suoi moduli (turni, progettazione, sapere, memoria) e studio su `v1`.
- Agentico (CR): porta `AgenticoRunnerConfig`, «I miei abbonamenti» con `RunnerAccounts`, `createRunnerExecutor`, credito finito con proposta del modello API.
- CMS: pagina di piattaforma dei runner (superadmin) con `RunnersSettings`, `runnerId` sul `TenantRecord`, Cloud Function con `forwardToRunner` e `installAndPair`.
- Futuro: portare gli abbonamenti quando un tenant cambia runner; scelta automatica del runner meno carico.
