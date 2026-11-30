# E0 — Linha de base: sinal confiável

Primeira onda do plano de auditoria pré-deploy. Objetivo: antes de corrigir
qualquer coisa de produto, saber se os sinais (CI, testes, harnesses) dizem a
verdade — e, onde não dizem, consertar o sinal ou registrar por quê.

Data: 30/11/2026 · Base: `main` em `8571fcb` + os commits deste PR.

Tudo aqui foi executado. O que não foi está marcado **NÃO VERIFICADO**.

---

## Resumo

| | Situação |
|---|---|
| CI na `main` | **Vermelho desde 24/11 02:40 UTC** num job (Lint). Causa: um script meu (`otimizar-imagens.js`, PR #343). **Corrigido** (E0.1). Antes disso, vermelho de 10/11 a 22/11 pelo tsc: em 3 semanas, ~31 h de verde (§1.1). |
| Os 11 jobs do CI, reproduzidos numa cópia limpa | 10 verdes de verdade · 1 verde só por tolerância (PostgreSQL — ver §1.3) |
| Outros workflows | **DR, k6 e Security desligados pelo GitHub desde 10–12/10** — não rodaram em nada de novembro (§1.4). Reproduzidos aqui: DR ok · k6 ok (todos os limites) · gitleaks **acusava 5 falsos positivos** (fixtures de teste) — corrigido, 0 no histórico inteiro (§1.5). |
| Harnesses | 46 arquivos = **39 harnesses + 7 auxiliares** (o plano dizia 44: contei os `.js`). 34 rodados agora; 5 dependem da chave real de IA e ficam para a E4. |
| 1ª bateria (antes das correções) | **26 de 34** verdes. As 8 falhas foram repetidas: 7 reproduziram; 1 é erro real da página, intermitente no harness e reproduzido de forma determinística por sonda. |
| Causa das falhas | **7 eram o harness**, não o produto (ficou para trás de decisões suas ou era frágil) — corrigidos aqui, um commit cada, 2 de 2 verdes depois. **1 é defeito de produto** (demonstração do Copiloto na home). |
| **Bateria final** (cópia limpa de `94e4893`, depois das correções) | **32 de 34** verdes. Os 2 restantes são sinais verdadeiros: `fundos-preguicosos` pega o defeito de produto E0-F2; `site-paginas` espera a sua decisão em E0-F1 (§2.3). |
| Achados para as próximas ondas | **E0-F1 (P1, E1):** a home, a ajuda e os Termos prometem "cada resposta conta 1"; o backend debita token real. **E0-F4 (P2, E1):** o e-mail de pacote avulso diz "3.840.000 tokens" a quem comprou 2.000 respostas. **E0-F2 (P2, E6):** a demonstração do Copiloto na home morre com exceção desde 24/11. **E0-F3 (P2, E2/E6):** `api-docs.html` roda o Swagger de uma CDN sem versão fixa nem SRI. |
| Portão da E0 | 11/11 verdes em **duas execuções seguidas na `main`** — depende do merge deste PR. **NÃO VERIFICADO** ainda. |

---

## 1. CI

### 1.1 O vermelho da `main` (E0.1)

O job "Lint (ESLint + Prettier)" roda `npm run lint` no backend e falha em
qualquer erro. Log do CI real em `8571fcb` (job 142090264056):

```
scripts/otimizar-imagens.js
  109:19  error  'document' is not defined  no-undef
  113:20  error  'document' is not defined  no-undef
✖ 90 problems (2 errors, 88 warnings)
```

`document` é usado dentro de `pagina.evaluate(...)`, que roda na página e não
no Node; o ESLint do backend está configurado para Node. Correção: `/* global
document */` com o porquê ao lado (commit `78d5d0c`).

| `npm run lint` (backend) | Resultado |
|---|---|
| antes (`8571fcb`) | 90 problems (**2 errors**, 88 warnings) — exit 1 |
| depois | 88 problems (**0 errors**, 88 warnings) — exit 0 |

**Histórico do CI na `main`** (cada execução de `push`, job a job, pela API
do GitHub):

| Período (UTC) | Estado | Job que falhava |
|---|---|---|
| até 09/11 | verde (1 falha isolada em 09/11) | |
| 10/11 (PR #316) → 22/11 17:38 | **vermelho** | Type Check (tsc); em 16/11 também o Jest |
| 22/11 19:05 → 23/11 22:53 | verde (13 execuções) | |
| 24/11 02:40 (merge do PR #343) → 30/11 | **vermelho** (13 execuções) | Lint — o corrigido acima |

Em três semanas a `main` ficou verde por cerca de 31 horas (22/11 19:05 a
24/11 02:40), e os merges
continuaram com o CI vermelho. Por isso o portão desta onda é "duas
execuções verdes **seguidas**", e por isso a recomendação do §5: a `main`
passar a exigir os checks antes do merge.

### 1.2 Os 11 jobs, reproduzidos localmente (E0.2)

Cópia limpa (`git worktree`) do commit `78d5d0c`, comandos idênticos aos do
`.github/workflows/ci.yml`, cada passo com `bash -eo pipefail` (a semântica do
Actions), sem o `NODE_PATH` global deste ambiente (o CI não tem).

| Job | CI real (`8571fcb`) | Local | Números |
|---|---|---|---|
| Static Checks | verde | **verde** (8 de 8 passos) | extensão **220/220** (118 s) · backend zero-dep 11/11 arquivos · cobertura 9/9 acima do piso · canário 10/10 seletores · bundles em sincronia (134 fontes) |
| Lint (ESLint + Prettier) | **vermelho** | **verde** | 0 errors, 88 warnings |
| Type Check (tsc) | verde | **verde** | |
| Unit + Integration (Jest) | verde | **verde** | **60 suítes / 362 testes** (18 s) |
| Security Gate | verde | **verde** | nenhum segredo no código · produção: **0 high/critical** |
| Smoke Tests (Redis real) | verde | **verde** | **19/19** |
| Docker Build | verde | **verde** | imagem em 34 s · `/health` ok no contêiner · Node **20.20.2** (o runtime de produção) |
| Security Audit (informativo) | verde (tolerante) | igual | backend com dev: 11 (1 low, 6 moderate, 4 high — os high são só de dev: `fast-uri`, `js-yaml`) · **produção: 3 moderate** (`uuid` via `gaxios`/`node-cron`) |
| Extension Bundle Build | verde | **verde** | 3 content scripts · `dist/` reconstruído **idêntico** ao versionado |
| Migrations (SQLite) | verde | **verde** | **23 de 23** aplicadas num banco vazio |
| Smoke Tests (PostgreSQL) | "verde" | **6/12 + 429 em cascata** | ver §1.3 |

Para o Docker local foi preciso liberar `dl-cdn.alpinelinux.org` na rede do
ambiente (o `apk add` do `Dockerfile` usa) e confiar na CA do proxy deste
ambiente com 3 linhas por estágio num `Dockerfile` **fora do repositório**.
O `Dockerfile` do projeto não mudou.

### 1.3 O job de PostgreSQL é verde por construção

O job tem `continue-on-error: true` e roda `npm run test:smoke || echo
"::warning::…"`. Reproduzido localmente com o mesmo `postgres:16-alpine`:
**6 passam, 6 falham** no fluxo de autenticação e o resto cai em 429 em
cascata — **igual ao log do CI real**. É o gap conhecido do driver assíncrono.

Não afeta produção: o `docker-compose.yml` não passa `DB_DRIVER` nem
`DATABASE_URL` ao backend (comentário nas linhas 243-247); o Postgres é um
perfil opcional que, ligado, não é usado. Fica registrado porque o check verde
desse job **não significa** que o caminho Postgres funciona.

### 1.4 Três workflows estão desligados pelo GitHub desde outubro

`GET /actions/workflows` (30/11):

| Workflow | Estado | Última execução | O que verifica |
|---|---|---|---|
| CI — Vórtex Pro | ativo | 30/11 (vermelho, §1.1) | os 11 jobs |
| CD — Deploy to VPS | ativo | só manual | — |
| **DR — backup restore drill** | **`disabled_inactivity`** | 12/10, verde | backup → desastre → restauração |
| **Performance — load smoke (k6)** | **`disabled_inactivity`** | 10/10, verde | carga leve |
| **Security** | **`disabled_inactivity`** | 12/10, **vermelho no Trivy** (gitleaks e CodeQL verdes) | segredos, SAST, dependências, Trivy |

O repositório ficou sem atividade de junho a novembro e o GitHub desliga
workflows agendados nesse caso. Os três têm gatilho em `push` e
`pull_request`, mas desligados não rodam em nenhum: **nenhum rodou durante os
mais de 140 commits de novembro**, que mexeram em backup, cobrança e
segurança.

### 1.5 Os três, reproduzidos aqui

| Workflow | Resultado local | Detalhe |
|---|---|---|
| **DR drill** (`npm run dr:drill`) | **ok** | backup comprimido → banco destruído → restaurado → `integrity_check: ok` → mesma impressão digital. Ressalva: semente mínima (1 linha por tabela, 0 transações de tokens); `backup.sh` com dado real é da E7. |
| **k6** (`tests/load/ci-smoke.k6.js`, mesmo ambiente do workflow) | **ok** — todos os limites | 0% de erro · 100% dos fluxos (3.063) · p95 leitura **1,74 ms** (limite 800) · p95 escrita **2,2 ms** (limite 1.200) · 9.189 checagens, 0 falhas. Máquina local sem concorrência: o número absoluto não vale para produção, o limite sim. |
| **gitleaks** (histórico completo, 604 commits, `--redact`) | **5 achados → 0** | Os 5 eram fixtures de teste (`JWT_SECRET`/`WEBHOOK_SECRET` "abcdef…", `ADMIN_KEY` "…-integration-…") entrados em 08–10/11, com o workflow já desligado: ao religar, o job ficaria vermelho. Não dá para marcá-las com "test" porque `config/index.js:15` recusa segredos com essa palavra. Corrigido (E0-H11): dois marcadores estreitos no `.gitleaks.toml`. Mutação: segredo aleatório em `src/` **e** em `tests/` continua pego; a fixture não. **Nenhum segredo real no histórico.** |
| **Trivy** | **NÃO VERIFICADO** | Nem no CI ele roda: em 12/10 o job morreu no "Set up job" — `Unable to resolve action aquasecurity/trivy-action@0.28.0, unable to find version 0.28.0`. Não troquei a referência porque não há como verificar aqui (workflow desligado não roda nem no PR). Dependências já são cobertas pelo audit-gate (§1.2) e segredos pelo gitleaks. |
| CodeQL / Dependency review | **NÃO VERIFICADO** | só rodam no GitHub. |

**Recomendação (só você pode fazer):** reativar os três (Actions → cada
workflow → "Enable workflow") e, no mesmo momento, trocar
`aquasecurity/trivy-action@0.28.0` por uma versão existente, fixada por SHA.
Com o E0-H11, o gitleaks já volta verde.

---

## 2. Harnesses (E0.3)

### 2.1 Como foi rodado

- Cópia limpa do repositório, com `npm ci` na raiz (os harnesses dependem do
  Playwright das devDependencies da raiz — o `npm ci` do CI, dentro do
  backend, não o instala).
- **Backend novo por harness** (SQLite vazio + provedor de IA falso), subido
  e derrubado a cada um: nenhum herda estado de outro. Sequencial: rodar
  navegadores em paralelo já deu falso positivo antes.
- Falha só conta se **reproduzir 2 vezes** e tiver explicação no código.
- Harness de **medição** (grava evidência, não falha) foi comparado com a
  referência "depois" versionada em `audit/evidencias/fase2/matriz/`.

### 2.2 Inventário e resultado

Legenda — *precisa*: **—** nada · **B** backend + provedor falso · **R** chave real.
*Tipo*: **A** asserção (sai 1 se falhar) · **M** medição.

| Harness | O que cobre | Precisa | Tipo | 1ª | 2ª | Causa | Correção | Bateria final (`94e4893`) |
|---|---|---|---|---|---|---|---|---|
| persistencia-matriz | chaves `whl_*` gravadas × mapa do sync | — | M | ok | | | | ok · 19 no sync, 43 só locais, 13 efêmeras |
| copilot-extract-harness | leitura da conversa nos DOMs antigo × atual | — | M | ok | | | | ok · = referência "depois" |
| suggestion-harness | o que a sugestão envia (última msg + histórico) | — | M | ok | | | | ok · = referência "depois" |
| autopilot-harness | guarda do autopiloto, duas abas | — | M | ok | | | | ok · = referência "depois" |
| autopilot-multichat | cenários A–F do autopiloto | — | A | ok | | | | ok · 19/19 |
| icone-extensao | clique no ícone (sem popup) | — | A | ok | | | | ok · 7/7 |
| landing-sem-cdn | home sem nenhum pedido externo | — | A | ok | | | | ok · nenhum externo |
| planos-anual | 4 cards, mensal/anual, links, celular | — | A | **falha** | **falha** | harness | H1, H2 · 2/2 | **ok** |
| signup-ciclo | cadastro com plano e ciclo | — | A | ok | | | | ok |
| backend-scenarios | backend real: guarda, falhas do provedor, saldo | B | M | ok | | | | ok · guarda idêntica à referência (§2.4) |
| ia-orcamento | teto de 35 s do servidor | B | A | ok | | | | ok · 4 faixas, 0 falha |
| licenca-fluxo | chave de acesso de ponta a ponta | B | M | ok* | | harness | H10 · 2/2 | ok · e-mail com o código conferido (§2.4) |
| training-sync-colisao | colisão de ids no sync do treinamento | B | M | ok | | | | ok · = referência (fora o id) |
| persistencia-duas-maquinas | troca de computador e isolamento | B | A | ok | | | | ok · 25/25 |
| painel-tokens | tela × banco depois de consumir e comprar | B | A | **3/7** | **3/7** | harness | H3 · 7/7 2× | **ok · 7/7** |
| extension-e2e | extensão real + WhatsApp simulado + sugestão | B | M | ok | | | | ok · = referência (fora o id da extensão) |
| sessao-unica-e2e | sessão única em dois perfis | B | M | ok | | | | ok · B derruba A; A derruba B |
| exemplos-entre-abas | 👍 no WhatsApp × tela de treinamento | B | A | ok | | | | ok · 3/3 |
| botoes-extensao | todo controle da extensão reage | B | A | ok | | | | ok · 0 mortos |
| extensao-interacoes | 12 interações reais na extensão | B | A | **rc 2** | **rc 2** | harness | H4 · 12/12 2× | **ok · 12/12** |
| extensao-varredura | todas as telas abrem limpas | B | A | ok | | | | ok · 17/17 |
| treino-busca-simulacao | busca do treinamento | B | A | ok | | | | ok · 15/15 (a busca sai na E4, a pedido seu) |
| seguranca-xss | XSS | B | A | ok | | | | ok · 4/4 |
| site-paginas | 10 páginas, guias, celular, console | B | A | **8/9** | **8/9** | E0-F1 | não alterado (§2.3) | **8/9** — espera a decisão da E1 |
| site-producao | cadastro, login, ícones, cursor, planos | B | A | **10/11** | **10/11** | harness | H6 · 11/11 2× | **ok · 11/11** |
| botoes-todas-paginas | todo botão de toda página reage | B | A | **1 morto** | **1 morto** | harness | H7 · 0 mortos 2× | **ok · 162 clicados, 49 links, 0 mortos** |
| dashboard-botoes | diagnóstico do DASH-01 | B | M | ok** | | superado | H9 | ferramenta de depuração |
| painel-respostas | painel em respostas, Business, anual | B | A | **rc 1** | **rc 1** | harness | H8 · 2/2 | **ok** |
| mobile-responsivo | celular, todas as páginas | B | A | ok | | | | ok · 204 verificações |
| notebook-rolagem | seção do notebook | B | A | ok | | | | ok |
| redesign-visual | 9 páginas, desktop e celular | B | A | ok | | | | ok |
| fundos-preguicosos | fundos sob demanda | B | A | **1 falha** | ok | **produto** | (E0-F2, onda E6) | **falha** — pega o erro real da home; 2 de 3 baterias |
| cache-estatico | cabeçalhos de cache | B | A | ok | | | | ok |
| paginas-fontes-csp | fontes locais, CSP, nada externo | B | A | ok | | | | ok · 0 violação |
| autopilot-real | autopiloto com IA real | R | — | | | | | **E4** |
| training-ui-real | treinamento pela tela, IA real | R | — | | | | | **E4** |
| learning-ui-real | aprendizado 👍/👎, IA real | R | — | | | | | **E4** |
| real-provider-check | chamadas reais ao provedor | R | — | | | | | **E4** |
| real-sampling | amostragem de respostas reais | R | — | | | | | **E4** |

\* o passo do e-mail nunca conferia nada (H10).  
\*\* `dashboard-botoes` sai 0 sempre (não tem asserção).

Auxiliares (não rodam sozinhos): `fake-provider.js`, `slow-provider.js`,
`log-fetch.js`, `redirect-fetch.js`, `wa-dom.js`, `start-backend.sh`,
`start-backend-real.sh`.

Tempo de cada bateria: ~45 min (final: 41 min). Os mais lentos: `mobile-responsivo`
477–533 s, `botoes-todas-paginas` 407–418 s, `botoes-extensao` 275 s,
`notebook-rolagem` 215–283 s.

### 2.3 Por que o `site-paginas` não foi alterado

A checagem que falha procura no guia de respostas o texto antigo ("~1.800
tokens por sugestão"). O guia hoje diz "cada resposta conta 1,
independente do tamanho" — e **isso também não bate com o débito real**
(E0-F1). Reescrever a checagem agora seria cravar como certo um dos dois
lados de uma decisão que é sua. Fica falhando, com o motivo registrado, até a
E1.

### 2.4 Medições comparadas com a referência

- `autopilot-harness`, `suggestion-harness`, `copilot-extract-harness`:
  **idênticos** à referência "depois" (fora data e hora).
- `training-sync-colisao`: idêntico, fora o id da FAQ (gerado por `Date.now()`).
- `extension-e2e`: 1 chave diferente de 10 — o id da extensão (aleatório por perfil).
- `backend-scenarios`: as colunas da guarda do autopiloto (allowAutoSend /
  risco / motivo) e os filtros de segurança são **idênticos**. Diferem: a
  variante A/B sorteada por requisição (e a saudação removida ou não por
  ela), o saldo inicial (95.640 × 499.640 tokens: a cota do trial mudou no
  TRIAL-01; o débito é 180 nos dois), carimbos de tempo e uma chamada a mais
  ao provedor no caso "malicious" na referência antiga.
- `licenca-fluxo`: igual à evidência `audit/evidencias/licenca/fluxo-chave.txt`
  nos passos 1-2 e 4-13. O passo 3 (o cliente recebeu o código por e-mail?)
  **nunca funcionou**: consultava colunas que não existem, e numa fila que só
  guarda envios que falharam. Corrigido (H10): agora lê o log do backend e
  mostra, 2 de 2, os dois e-mails da conta — "Bem-vindo ao Vórtex Pro" e
  "Pagamento confirmado — Vórtex Pro" (o que leva o código:
  `subscription.activated` → `sendPaymentConfirmed({ subscriptionCode })`,
  `utils/emailListeners.js:90-104`). Envio em dry-run: sem `SENDGRID_API_KEY`
  aqui; o envio real é da E8.

---

## 3. Achados

### 3.1 De produto — vão para as próximas ondas

**E0-F1 · P1 · onda E1 (dinheiro) — "cada resposta conta 1" × débito por token**

Prometido ao cliente:
- home, FAQ (`index.html:3396`): "Não cobramos por caractere nem por token:
  cada resposta conta 1, independente de quanto a IA leu do seu treinamento
  (FAQs, produtos, dados do negócio) e do histórico da conversa";
- Ajuda (`help.html:169` e `:188`): "cada resposta conta 1, independente do tamanho";
- **Termos de Uso, §6** (`terms.html`): resposta é "cada mensagem gerada…
  independentemente da extensão do texto gerado".

O que o backend faz: debita o **token real** de cada chamada
(`AIRouterService.js:612-622`: `prompt_tokens + completion_tokens`), e a tela
mostra `floor(tokens / 1.920)` como respostas (`TokenService.js:155-157`;
1.920 é a **média** medida no ECON-01, `TokenService.js:26-36`).

Medido (provedor falso, que reporta 180 tokens por chamada): **2 respostas
geradas → 360 tokens debitados → o painel foi de 2.050 para 2.049
respostas** (`painel-tokens`, 2 de 2 execuções). Com o provedor real, quem
tem treinamento grande e conversas longas gasta mais de 1 "resposta" por
resposta — e recebe menos do que o plano promete; quem tem pouco contexto,
o contrário. A medição com a chave real (quanto varia com o tamanho do
treinamento) é da E4.

**Decisão sua**, uma das duas: (a) debitar uma resposta fixa por resposta
gerada (casa com a promessa; a variação de custo fica com você), ou (b) mudar
a home, a ajuda e os Termos para dizer que a cota é uma média. Eu recomendo
(a): é o que está nos Termos e o que o cliente entende.

**E0-F4 · P2 · onda E1 — o e-mail de pacote avulso ainda fala em tokens**

`utils/emailListeners.js:71-87` (`tokens.topup_confirmed`): assunto
"🪙 N tokens adicionados", corpo "Adicionamos N tokens à sua conta". Quem
comprou o pacote de **2.000 respostas** recebe "**3.840.000 tokens
adicionados**" — unidade que ele não comprou, número 1.920× maior. O P4
trocou site e painel para respostas; este e-mail ficou para trás. Só leitura
de código (o caminho do pacote pago passa pelo pagamento real, E1/E8).

**E0-F2 · P2 · onda E6 (site) — a demonstração do Copiloto na home morre**

`index.html:3788` faz `chatMock.insertBefore(msg, card)`. Desde o commit
`4527889` (24/11, reposicionamento do Modo Copiloto — feito por mim), o
`.chat-ai-card` fica dentro de `#cop-painel`, não é mais filho direto do
`.chat-mock`, e a chamada lança `NotFoundError`. Como acontece dentro de um
`setTimeout`, o ciclo da animação para ali: a IA digita a primeira mensagem e
a demonstração congela, sem o "enviado". Todo visitante que fica ~6 s na
seção gera um erro de JavaScript (e, com o Sentry do navegador ligado, um
evento).

Prova: sonda que rola até a seção e espera 12 s — erro em **390 px e em
1440 px**, `at index.html:3788:20`, com `card.parentNode = #cop-painel`.
O `fundos-preguicosos` pegou na 1ª execução e não na 2ª porque não para
nessa seção de propósito.

Não corrigido aqui: é a página de vendas, que você aprovou, e a correção
precisa de verificação visual (onde a bolha "enviada" aparece). Vai para a E6.

**E0-F3 · P2 · ondas E2/E6 — `api-docs.html` executa script de CDN sem versão fixa**

`api-docs.html:16-17` carrega `swagger-ui-dist@5` do jsDelivr — versão maior
"5", sem SRI. Em 30/11 a CDN entregou a **5.36.0, compilada em 23/11**: o
que roda na nossa origem muda sem nenhum commit nosso. Na mesma origem do
painel, um pacote comprometido leria o `localStorage` (onde fica o
`wh_jwt`). Correção provável: versão exata + SRI, ou auto-hospedar como foi
feito com o cobe e o Spline no SITE-03.

### 3.2 Dos harnesses — corrigidos neste PR (um commit cada)

| Id | Harness | Defeito | Prova |
|---|---|---|---|
| H1 | planos-anual | print da aba desktop nunca estabiliza com a aba do celular aberta (duas páginas com WebGL renderizado por CPU) | experimento: servidor real × próprio, aba à frente, 120 quadros estáveis parada; fechar a aba do celular resolve (3/3) |
| H2 | planos-anual | filtro de ruído testava o texto da mensagem; o 404 de `/config.js` só traz a URL em `location` | sonda com `m.location().url`: 3/3 |
| H3 | painel-tokens | conferia tokens numa tela que mostra respostas (P4) | `dashboard.html:872-886`, `TokenService.js:140-163` |
| H4 | extensao-interacoes | ainda abria o popup que você mandou apagar | ERR_FILE_NOT_FOUND 2/2 |
| H6 | site-producao | exigia "só 3 planos e nenhum anual" (antes do P2 e do P3) | mutação da regra nova |
| H7 | botoes-todas-paginas | contava o logotipo do Swagger UI (`<a>` sem href, de terceiro) como botão morto | sonda: `<a class="link">` sem href na `.topbar` |
| H8 | painel-respostas | contava os 401 da carga **sem sessão** que o próprio harness fazia | sonda: os 6 401 todos na fase sem token |
| H9 | dashboard-botoes | diagnóstico antigo, sem asserção, critério estreito | marcado como superado (só comentário) |
| H10 | licenca-fluxo | passo 3 consultava `event_type`/`payload` (não existem) numa fila que só guarda falhas; o envio em dry-run só aparece no log | `database-legacy.js:1241-1253`, `EmailService.js:46,56,62-64,107` |
| H11 | `.gitleaks.toml` (CI) | 5 fixtures de teste acusadas como segredo vazado | gitleaks no histórico: 5 → 0; mutação em §1.5 |

(H5 seria o `site-paginas`; ver §2.3.)

### 3.3 Observações (P3) — sem correção agora

1. **Versões dessincronizadas**: `npm run validate:versions` falha — raiz
   9.6.0 × manifest 9.6.6 (backend 9.5.8). Não está no CI. Acertar no
   congelamento (E9).
2. **`npm run lint` da extensão não funciona**: não existe configuração de
   ESLint na extensão. Não está no CI.
3. **`otimizar-imagens.js --conferir` dá alarme falso** numa cópia recém-clonada:
   compara data de modificação, que o git não preserva. Não está no CI (o
   próprio cabeçalho diz "É o que a CI pode rodar" — se for para a CI, trocar
   por conteúdo).
4. **Os harnesses precisam do `npm ci` na raiz**; o CI só instala o backend.
5. **Sessão única × login "de site"** (`licenca-fluxo` passo 9, igual à
   evidência antiga): a sessão única vale para a extensão (LIC-02, provado
   pelo `sessao-unica-e2e`), mas dois logins sem identificação de aparelho
   usam a IA ao mesmo tempo. Pergunta para a E2: dá para contornar a sessão
   única da extensão logando "como site"?
6. **Deploy não depende do CI**: `deploy.yml` é só manual hoje. Se o gatilho
   em `push` voltar, precisa exigir o CI verde antes (E9).

---

## 4. NÃO VERIFICADO

1. **Duas execuções seguidas do CI verdes na `main`** — o portão da E0. Depende
   do merge deste PR; a primeira execução é a do próprio merge.
2. **Node 20 nas suítes**: localmente rodei com Node 22.23. O Node 20 está
   coberto só pelo contêiner Docker (`/health` ok em 20.20.2) e pelo CI real.
3. Os **5 harnesses de chave real** (E4).
4. **Trivy, CodeQL e Dependency review**: só rodam no GitHub, e o Trivy nem
   lá (§1.5).
5. **WhatsApp real**: nada nesta onda depende dele; continua com você (E8).

---

## 5. Portão da E0 e próximos passos

- Portão: CI 11/11 verde na `main` **duas vezes seguidas** — após o merge.
- **Recomendação (configuração sua no GitHub):** proteger a `main` exigindo
  os checks do CI antes do merge (Settings → Branches → regra para `main` →
  "Require status checks to pass": Static Checks, Lint, Type Check, Jest,
  Security Gate, Smoke Tests, Docker Build, Extension Bundle Build,
  Migrations). Os dois informativos (Security Audit e Smoke PostgreSQL) ficam
  de fora, porque são verdes por construção. Sem isso, o histórico do §1.1
  tende a se repetir. Eu não tenho permissão para mudar isso.
- **Recomendação (só você pode fazer):** reativar DR, k6 e Security, com a
  referência do Trivy trocada (§1.5).
- E1 começa por **E0-F1** (precisa da sua decisão: (a) ou (b)) e inclui **E0-F4**.
- E0-F2 e E0-F3 entram nas ondas E6 e E2.
- Pedidos novos de 30/11, incorporados à **E4** (IA): remover o campo de busca
  do Treinamento e a camada de identidade profissional da IA (sugestão e
  autopiloto, todas as personas, 4 segmentos, antes × depois com a chave
  real). Ficam na E4 porque é onde estão os testes com o provedor real, que
  esses pedidos exigem.
